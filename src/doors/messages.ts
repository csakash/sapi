/**
 * Anthropic Messages entry point (`POST /v1/messages`, plan §8). Translates the request into the
 * internal format and the internal events back into Anthropic's JSON and named-SSE shapes.
 *
 * Text, client tools (`tools` with `input_schema`, `tool_choice`, `disable_parallel_tool_use`),
 * `tool_use` and `tool_result` blocks, and JSON output (`output_config.format`). sapi never runs a
 * tool: server tools (web search, code execution, bash, text editor, …), MCP servers, containers
 * and non-text blocks are refused with a 400. Sampling parameters (including `max_tokens`, which
 * the SDK always sends) can't be honoured by the provider, so they're dropped and listed in
 * `x-sapi-ignored-params`, or refused when `strict_params` is on. Error messages are fixed
 * strings; caller text never appears in them except a name passed through `safeName`.
 */
import { z } from "zod";
import type {
  CanonicalEvent,
  CanonicalMessage,
  ErrorKind,
  FinishReason,
  OutputSpec,
  ToolCall,
  ToolChoice,
  ToolSpec,
  Usage,
} from "../canonical.ts";
import { GatewayError } from "../canonical.ts";
import { invalidRequest, safeName, sseEvent, unhandledParams } from "./common.ts";
import {
  checkConversation,
  callId as checkedCallId,
  checkToolSet,
  historyCall,
  hostedToolError,
  jsonSchemaOutput,
  namedChoice,
  toolSpec,
} from "./tools.ts";
import type { Answer, Door, DoorMeta, ParsedRequest, StreamWriter } from "./types.ts";

const Block = z.looseObject({ type: z.string() });
const Content = z.union([z.string(), z.array(Block)]);

const Message = z.looseObject({
  role: z.enum(["user", "assistant"]),
  content: Content,
});

/** System blocks are text only; extra keys such as `cache_control` are accepted and ignored. */
const SystemBlock = z.looseObject({ type: z.literal("text"), text: z.string() });

const Tool = z.looseObject({
  type: z.string().nullish(),
  name: z.unknown(),
  description: z.unknown().optional(),
  input_schema: z.unknown().optional(),
  strict: z.boolean().nullish(),
});

const ToolChoiceSchema = z.looseObject({
  type: z.enum(["auto", "any", "tool", "none"]),
  name: z.unknown().optional(),
  disable_parallel_tool_use: z.boolean().nullish(),
});

const Format = z.looseObject({ type: z.string(), schema: z.unknown().optional() });

const MessagesRequest = z.looseObject({
  model: z.string().min(1).max(200),
  messages: z.array(Message).min(1).max(2000),
  system: z.union([z.string(), z.array(SystemBlock)]).optional(),
  stream: z.boolean().optional(),
  // Always sent by the SDK; validated here, then listed as ignored (it isn't in HANDLED).
  max_tokens: z.number().optional(),
  tools: z.array(Tool).max(1000).nullish(),
  tool_choice: ToolChoiceSchema.nullish(),
  output_config: z.looseObject({ format: Format.nullish(), effort: z.unknown().optional() }).nullish(),
  // The structured-outputs beta's name for the same thing.
  output_format: Format.nullish(),
  mcp_servers: z.unknown().optional(),
  container: z.unknown().optional(),
});

const HANDLED = new Set([
  "model",
  "messages",
  "system",
  "stream",
  "tools",
  "tool_choice",
  "output_config",
  "output_format",
  "mcp_servers",
  "container",
]);

/** Blocks produced by tools the provider runs itself. */
const SERVER_BLOCKS = new Set([
  "server_tool_use",
  "web_search_tool_result",
  "web_fetch_tool_result",
  "code_execution_tool_result",
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
  "tool_search_tool_result",
  "mcp_tool_use",
  "mcp_tool_result",
  "container_upload",
]);

const set = (v: unknown) => v !== undefined && v !== null;

function blockText(b: { type: string; text?: unknown }, where: string): string {
  if (b.type !== "text") {
    throw new GatewayError(
      "bad_request",
      `Only text content is supported by this provider (${where} has a "${safeName(b.type)}" part).`,
      { param: "messages" },
    );
  }
  if (typeof b.text !== "string") {
    throw new GatewayError("bad_request", `Invalid request: ${where}: a text block needs a text string.`, {
      param: "messages",
    });
  }
  return b.text;
}

/** One API message becomes one or more internal ones: tool results first, then the user's text. */
function toCanonical(m: z.infer<typeof Message>, i: number): CanonicalMessage[] {
  const where = `messages[${i}]`;
  if (typeof m.content === "string") return [{ role: m.role, text: m.content }];
  const texts: string[] = [];
  const calls: ToolCall[] = [];
  const results: CanonicalMessage[] = [];
  m.content.forEach((raw, j) => {
    const b = raw as Record<string, unknown> & { type: string };
    const at = `${where}.content[${j}]`;
    if (SERVER_BLOCKS.has(b.type)) throw hostedToolError(b.type, where);
    if (b.type === "tool_use") {
      if (m.role !== "assistant")
        throw new GatewayError("bad_request", `Invalid request: ${at}: tool_use blocks belong in assistant messages.`, {
          param: where,
        });
      calls.push(historyCall(b.id, b.name, b.input ?? {}, at));
    } else if (b.type === "tool_result") {
      if (m.role !== "user")
        throw new GatewayError("bad_request", `Invalid request: ${at}: tool_result blocks belong in user messages.`, {
          param: where,
        });
      const content = b.content;
      let text: string;
      if (content === undefined || content === null) text = "";
      else if (typeof content === "string") text = content;
      else if (Array.isArray(content))
        text = content
          .map((c, k) => {
            const pb = Block.safeParse(c);
            if (!pb.success)
              throw new GatewayError("bad_request", `Invalid request: ${at}.content[${k}]: expected a block.`, {
                param: where,
              });
            return blockText(pb.data as { type: string; text?: unknown }, `${at}.content[${k}]`);
          })
          .join("\n");
      else throw new GatewayError("bad_request", `Invalid request: ${at}.content.`, { param: where });
      results.push({
        role: "tool",
        callId: checkedCallId(b.tool_use_id, `${at}.tool_use_id`),
        name: "",
        text,
        ...(b.is_error === true ? { isError: true } : {}),
      });
    } else texts.push(blockText(b, where));
  });
  if (m.role === "assistant")
    return [
      calls.length
        ? { role: "assistant", text: texts.join("\n"), toolCalls: calls }
        : { role: "assistant", text: texts.join("\n") },
    ];
  const out = [...results];
  if (texts.length || results.length === 0) out.push({ role: "user", text: texts.join("\n") });
  return out;
}

function parseTools(raw: z.infer<typeof Tool>[] | null | undefined): ToolSpec[] {
  if (!raw) return [];
  return checkToolSet(
    raw.map((t, i) => {
      const where = `tools[${i}]`;
      if (set(t.type) && t.type !== "custom") throw hostedToolError(String(t.type), where);
      return toolSpec(
        { name: t.name, description: t.description, parameters: t.input_schema, strict: t.strict ?? false },
        where,
      );
    }),
  );
}

function parseChoice(raw: z.infer<typeof ToolChoiceSchema> | null | undefined, tools: ToolSpec[]) {
  const param = "tool_choice";
  const parallel = raw?.disable_parallel_tool_use !== true;
  if (!raw) return { choice: { type: tools.length ? "auto" : "none" } as ToolChoice, parallel };
  if (raw.type === "none") return { choice: { type: "none" } as ToolChoice, parallel };
  if (tools.length === 0 && raw.type !== "auto")
    throw new GatewayError("bad_request", "tool_choice needs at least one tool.", { param });
  if (raw.type === "auto") return { choice: { type: "auto" } as ToolChoice, parallel };
  if (raw.type === "any") return { choice: { type: "required" } as ToolChoice, parallel };
  return { choice: namedChoice(tools, raw.name, param), parallel };
}

function parseFormat(req: z.infer<typeof MessagesRequest>): OutputSpec | undefined {
  const f = req.output_config?.format ?? req.output_format;
  const where = req.output_config?.format ? "output_config.format" : "output_format";
  if (!f) return undefined;
  if (f.type !== "json_schema")
    throw new GatewayError("bad_request", `Output format "${safeName(f.type)}" isn't supported.`, { param: where });
  return jsonSchemaOutput({ schema: f.schema, strict: true }, where);
}

export function parseMessagesRequest(body: unknown, strictParams: boolean): ParsedRequest {
  const r = MessagesRequest.safeParse(body);
  if (!r.success) throw invalidRequest(r.error);
  const req = r.data;
  if (set(req.mcp_servers) && !(Array.isArray(req.mcp_servers) && req.mcp_servers.length === 0)) {
    throw new GatewayError("bad_request", "MCP servers (mcp_servers) aren't supported by sapi.", {
      param: "mcp_servers",
    });
  }
  if (set(req.container)) {
    throw new GatewayError("bad_request", "Code execution containers (container) aren't supported by sapi.", {
      param: "container",
    });
  }
  const tools = parseTools(req.tools);
  const { choice, parallel } = parseChoice(req.tool_choice, tools);
  const output = parseFormat(req);

  // max_tokens is required by the Messages API, so every client sends it. It is listed as ignored
  // but never refused, or strict_params would turn every Anthropic SDK call into a 400.
  const unknownOrIgnored = unhandledParams(body, HANDLED, false);
  if (set(req.output_config?.effort)) unknownOrIgnored.push("output_config.effort");
  unknownOrIgnored.sort();
  const refused = unknownOrIgnored.filter((k) => k !== "max_tokens");
  if (strictParams && refused.length > 0)
    unhandledParams(Object.fromEntries(refused.map((k) => [k, true])), HANDLED, true);

  const messages: CanonicalMessage[] = req.messages.flatMap((m, i) => toCanonical(m, i));
  checkConversation(messages, "messages");
  const out: ParsedRequest = {
    alias: req.model,
    messages,
    stream: req.stream === true,
    ignoredParams: unknownOrIgnored,
  };
  if (typeof req.system === "string") out.system = req.system;
  else if (req.system) out.system = req.system.map((b) => b.text).join("\n\n");
  if (tools.length) {
    out.tools = tools;
    out.toolChoice = choice;
    out.parallelToolCalls = parallel;
  }
  if (output) out.output = output;
  return out;
}

export type MessagesMeta = { id: string; model: string };

export function messagesMeta(m: DoorMeta): MessagesMeta {
  const tail = m.requestId.startsWith("req_") ? m.requestId.slice(4) : m.requestId;
  return { id: `msg_${tail}`, model: m.model };
}

const STOP_REASON: Record<FinishReason, string> = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use" };

function usageJson(u: Usage | undefined) {
  return {
    input_tokens: u?.input ?? 0,
    output_tokens: u?.output ?? 0,
    cache_creation_input_tokens: u?.cacheWrite ?? 0,
    cache_read_input_tokens: u?.cacheRead ?? 0,
  };
}

/** The arguments of a checked call: always a JSON object by then. */
const inputOf = (c: ToolCall): unknown => JSON.parse(c.arguments);

export function messageJson(meta: MessagesMeta, answer: Answer) {
  const content: unknown[] = [];
  if (answer.text || answer.toolCalls.length === 0) content.push({ type: "text", text: answer.text });
  for (const c of answer.toolCalls) content.push({ type: "tool_use", id: c.id, name: c.name, input: inputOf(c) });
  return {
    id: meta.id,
    type: "message",
    role: "assistant",
    model: meta.model,
    content,
    stop_reason: STOP_REASON[answer.finish],
    stop_sequence: null,
    usage: usageJson(answer.usage),
  };
}

/** Turns internal events into Anthropic's named SSE events for one streamed message. */
export class MessagesStreamWriter implements StreamWriter {
  private started = false;
  private finished = false;
  private next = 0;
  private openText: number | null = null;
  private usage: Usage | undefined;

  constructor(private readonly meta: MessagesMeta) {}

  private closeText(out: Uint8Array[]): void {
    if (this.openText === null) return;
    out.push(sseEvent("content_block_stop", { type: "content_block_stop", index: this.openText }));
    this.openText = null;
  }

  private openTextBlock(out: Uint8Array[]): void {
    if (this.openText !== null) return;
    this.openText = this.next++;
    out.push(
      sseEvent("content_block_start", {
        type: "content_block_start",
        index: this.openText,
        content_block: { type: "text", text: "" },
      }),
    );
  }

  frames(ev: CanonicalEvent): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (this.finished) return out;
    // A start that never came is sent before the first block: the SDK needs message_start first.
    if (!this.started && (ev.type === "start" || ev.type === "text" || ev.type === "tool_call" || ev.type === "done")) {
      this.started = true;
      out.push(
        sseEvent("message_start", {
          type: "message_start",
          message: {
            id: this.meta.id,
            type: "message",
            role: "assistant",
            model: this.meta.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
      );
    }
    if (ev.type === "text") {
      this.openTextBlock(out);
      out.push(
        sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: this.openText,
          delta: { type: "text_delta", text: ev.delta },
        }),
      );
    }
    // A call is sent whole, once it has passed the output check.
    if (ev.type === "tool_call") {
      this.closeText(out);
      const index = this.next++;
      out.push(
        sseEvent("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: ev.call.id, name: ev.call.name, input: {} },
        }),
        sseEvent("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: ev.call.arguments },
        }),
        sseEvent("content_block_stop", { type: "content_block_stop", index }),
      );
    }
    if (ev.type === "usage") this.usage = ev.usage;
    if (ev.type === "done") {
      this.finished = true;
      if (this.next === 0) this.openTextBlock(out);
      this.closeText(out);
      out.push(
        sseEvent("message_delta", {
          type: "message_delta",
          delta: { stop_reason: STOP_REASON[ev.finish], stop_sequence: null },
          usage: usageJson(this.usage),
        }),
        sseEvent("message_stop", { type: "message_stop" }),
      );
    }
    return out;
  }

  error(e: GatewayError): Uint8Array[] {
    this.finished = true;
    return [sseEvent("error", anthropicError(e))];
  }
}

const ANTHROPIC_TYPE: Partial<Record<ErrorKind, string>> = {
  unauthorized: "authentication_error",
  forbidden: "permission_error",
  bad_request: "invalid_request_error",
  method_not_allowed: "invalid_request_error",
  unsupported_media_type: "invalid_request_error",
  not_found: "not_found_error",
  payload_too_large: "request_too_large",
  rate_limited: "rate_limit_error",
  client_budget_exceeded: "rate_limit_error",
  provider_window_exhausted: "rate_limit_error",
  timeout: "timeout_error",
};

/** Anthropic-shaped error body with sapi's own kind added. */
export function anthropicError(e: GatewayError) {
  return {
    type: "error",
    error: { type: ANTHROPIC_TYPE[e.kind] ?? "api_error", message: e.message, sapi_error_kind: e.kind },
  };
}

export const messagesDoor: Door = {
  name: "messages",
  parse: parseMessagesRequest,
  complete: (meta, _parsed, answer) => messageJson(messagesMeta(meta), answer),
  stream: (meta) => new MessagesStreamWriter(messagesMeta(meta)),
  errorBody: anthropicError,
};
