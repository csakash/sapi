/**
 * OpenAI Responses entry point (`POST /v1/responses`, plan §8). Translates the request into the
 * internal format and the internal events back into the Responses JSON and named-SSE shapes.
 *
 * sapi is stateless: stored responses, conversations, background runs and stored prompts are
 * refused, so every request carries the whole conversation in `input`. Text, function tools
 * (`tools`, `tool_choice` including `allowed_tools`, `parallel_tool_calls`), `function_call` and
 * `function_call_output` items, and JSON output (`text.format`). sapi never runs a tool: tools
 * the provider would run (web search, file search, code interpreter, MCP, shell, …), custom tools
 * and non-text parts are refused with a 400. Parameters the provider can't honour are dropped and
 * listed in `x-sapi-ignored-params`, or refused when `strict_params` is on. Error messages are
 * fixed strings; caller text never appears in them except a name passed through `safeName`.
 */
import { z } from "zod";
import type {
  CanonicalEvent,
  CanonicalMessage,
  OutputSpec,
  ToolCall,
  ToolChoice,
  ToolSpec,
  Usage,
} from "../canonical.ts";
import { GatewayError } from "../canonical.ts";
import { openAiError } from "./chat.ts";
import { invalidRequest, safeName, sseEvent, unhandledParams } from "./common.ts";
import {
  allowedSubset,
  checkConversation,
  callId as checkedCallId,
  checkToolSet,
  customToolError,
  historyCall,
  hostedToolError,
  jsonSchemaOutput,
  namedChoice,
  toolSpec,
} from "./tools.ts";
import type { Answer, Door, DoorMeta, ParsedRequest, StreamWriter } from "./types.ts";

const Part = z.looseObject({ type: z.string() });
const Content = z.union([z.string(), z.array(Part)]);

/** Any input item: only its type is checked here, so an unsupported item gets a clear 400. */
const InputItem = z.looseObject({ type: z.string().optional() });

/** A message item, checked once the item is known to be a message. */
const MessageItem = z.looseObject({
  type: z.literal("message").optional(),
  role: z.enum(["user", "assistant", "system", "developer"]),
  content: Content,
});

const Tool = z.looseObject({
  type: z.string(),
  name: z.unknown().optional(),
  description: z.unknown().optional(),
  parameters: z.unknown().optional(),
  strict: z.boolean().nullish(),
});

const ResponsesRequest = z.looseObject({
  model: z.string().min(1).max(200),
  input: z.union([z.string(), z.array(InputItem).max(2000)]),
  instructions: z.string().nullish(),
  stream: z.boolean().optional(),
  previous_response_id: z.unknown().optional(),
  conversation: z.unknown().optional(),
  tools: z.array(Tool).max(1000).nullish(),
  tool_choice: z.unknown().optional(),
  parallel_tool_calls: z.boolean().nullish(),
  text: z.looseObject({ format: z.looseObject({ type: z.string() }).nullish() }).nullish(),
  background: z.boolean().nullish(),
  prompt: z.unknown().optional(),
});

const HANDLED = new Set([
  "model",
  "input",
  "instructions",
  "stream",
  "previous_response_id",
  "conversation",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "background",
  "prompt",
]);
/** `text` is handled when it only sets the format; anything more in it (verbosity) is listed. */
const HANDLED_WITH_TEXT = new Set([...HANDLED, "text"]);

const TEXT_PARTS = new Set(["input_text", "output_text"]);
const CUSTOM_ITEMS = new Set(["custom_tool_call", "custom_tool_call_output"]);

const set = (v: unknown) => v !== undefined && v !== null;

function textOf(content: z.infer<typeof Content>, where: string): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const p of content) {
    if (!TEXT_PARTS.has(p.type)) {
      throw new GatewayError(
        "bad_request",
        `Only text content is supported by this provider (${where} has a "${safeName(p.type)}" part).`,
        { param: "input" },
      );
    }
    if (typeof p.text !== "string") {
      throw new GatewayError("bad_request", `Invalid request: ${where}: a text part needs a text string.`, {
        param: "input",
      });
    }
    parts.push(p.text);
  }
  return parts.join("\n");
}

/** A schema problem inside `input[i]`, reported with its full path (never the value). */
function itemInvalid(i: number, error: z.ZodError): GatewayError {
  return invalidRequest(new z.ZodError(error.issues.map((issue) => ({ ...issue, path: ["input", i, ...issue.path] }))));
}

function parseTools(raw: z.infer<typeof Tool>[] | null | undefined): ToolSpec[] {
  if (!raw) return [];
  return checkToolSet(
    raw.map((t, i) => {
      const where = `tools[${i}]`;
      if (t.type === "custom") throw customToolError(where);
      if (t.type !== "function") throw hostedToolError(t.type, where);
      // The Responses API treats a function tool as strict unless it says otherwise.
      return toolSpec(
        { name: t.name, description: t.description, parameters: t.parameters, strict: t.strict ?? true },
        where,
      );
    }),
  );
}

function parseChoice(raw: unknown, tools: ToolSpec[]): { tools: ToolSpec[]; choice: ToolChoice } {
  const param = "tool_choice";
  if (raw === undefined || raw === null) return { tools, choice: { type: tools.length ? "auto" : "none" } };
  if (raw === "none" || raw === "auto" || raw === "required") {
    if (raw === "required" && tools.length === 0)
      throw new GatewayError("bad_request", 'tool_choice "required" needs at least one tool.', { param });
    return { tools, choice: { type: raw } };
  }
  const c = z.looseObject({ type: z.string() }).safeParse(raw);
  if (!c.success)
    throw new GatewayError("bad_request", "Invalid request: tool_choice isn't a valid choice.", { param });
  const obj = raw as Record<string, unknown>;
  if (c.data.type === "function") return { tools, choice: namedChoice(tools, obj.name, param) };
  if (c.data.type === "allowed_tools") {
    const a = z
      .looseObject({
        mode: z.enum(["auto", "required"]),
        tools: z.array(z.looseObject({ type: z.string(), name: z.unknown().optional() })).max(1000),
      })
      .safeParse(raw);
    if (!a.success) throw new GatewayError("bad_request", "Invalid request: tool_choice (allowed_tools).", { param });
    for (const t of a.data.tools) if (t.type !== "function") throw hostedToolError(t.type, param);
    return {
      tools: allowedSubset(
        tools,
        a.data.tools.map((t) => t.name),
        param,
      ),
      choice: { type: a.data.mode },
    };
  }
  if (c.data.type === "custom") throw customToolError(param);
  throw hostedToolError(c.data.type, param);
}

function parseFormat(text: z.infer<typeof ResponsesRequest>["text"]): OutputSpec | undefined {
  const f = text?.format;
  if (!f || f.type === "text") return undefined;
  if (f.type === "json_object") return { type: "json_object" };
  if (f.type === "json_schema") return jsonSchemaOutput(f as Record<string, unknown>, "text.format");
  throw new GatewayError("bad_request", `text.format "${safeName(f.type)}" isn't supported.`, { param: "text" });
}

export function parseResponsesRequest(body: unknown, strictParams: boolean): ParsedRequest {
  const r = ResponsesRequest.safeParse(body);
  if (!r.success) throw invalidRequest(r.error);
  const req = r.data;
  for (const param of ["previous_response_id", "conversation"] as const) {
    if (set(req[param])) {
      throw new GatewayError("bad_request", "sapi is stateless: send the whole conversation in input.", { param });
    }
  }
  if (set(req.prompt)) {
    throw new GatewayError("bad_request", "Stored prompt templates (prompt) aren't supported: sapi is stateless.", {
      param: "prompt",
    });
  }
  if (req.background === true) {
    throw new GatewayError("bad_request", "Background responses aren't supported: sapi is stateless.", {
      param: "background",
    });
  }
  const { tools, choice } = parseChoice(req.tool_choice, parseTools(req.tools));
  const output = parseFormat(req.text);

  const text = req.text;
  const textIsPlain = !text || Object.entries(text).every(([k, v]) => k === "format" || !set(v));
  const unknownOrIgnored = unhandledParams(body, textIsPlain ? HANDLED_WITH_TEXT : HANDLED, strictParams);

  const systemParts: string[] = [];
  if (typeof req.instructions === "string") systemParts.push(req.instructions);
  const messages: CanonicalMessage[] = [];
  if (typeof req.input === "string") {
    messages.push({ role: "user", text: req.input });
  } else {
    req.input.forEach((item, i) => {
      const where = `input[${i}]`;
      const type = item.type ?? "message";
      const raw = item as Record<string, unknown>;
      if (CUSTOM_ITEMS.has(type)) throw customToolError(where);
      if (type === "item_reference") {
        throw new GatewayError(
          "bad_request",
          "sapi is stateless: send the items themselves, not item_reference (set store: false in the client).",
          { param: where },
        );
      }
      if (type === "function_call") {
        const call = historyCall(raw.call_id, raw.name, raw.arguments, where);
        const last = messages[messages.length - 1];
        if (last?.role === "assistant") last.toolCalls = [...(last.toolCalls ?? []), call];
        else messages.push({ role: "assistant", text: "", toolCalls: [call] });
        return;
      }
      if (type === "function_call_output") {
        const out = raw.output;
        const resultText =
          typeof out === "string"
            ? out
            : Array.isArray(out)
              ? textOf(out as z.infer<typeof Content>, `${where}.output`)
              : null;
        if (resultText === null)
          throw new GatewayError("bad_request", `Invalid request: ${where}.output: expected text.`, { param: where });
        messages.push({
          role: "tool",
          callId: checkedCallId(raw.call_id, `${where}.call_id`),
          name: "",
          text: resultText,
        });
        return;
      }
      if (type !== "message") {
        throw new GatewayError(
          "bad_request",
          `Only message and function call items are supported in input (${where} is a "${safeName(type)}" item).`,
          { param: where },
        );
      }
      const m = MessageItem.safeParse(item);
      if (!m.success) throw itemInvalid(i, m.error);
      const itemText = textOf(m.data.content, where);
      if (m.data.role === "system" || m.data.role === "developer") systemParts.push(itemText);
      else messages.push({ role: m.data.role, text: itemText });
    });
  }
  if (messages.length === 0)
    throw new GatewayError("bad_request", "At least one user message is required.", { param: "input" });
  checkConversation(messages, "input");
  const out: ParsedRequest = {
    alias: req.model,
    messages,
    stream: req.stream === true,
    ignoredParams: unknownOrIgnored,
  };
  if (systemParts.length) out.system = systemParts.join("\n\n");
  if (tools.length) {
    out.tools = tools;
    out.toolChoice = choice;
    out.parallelToolCalls = req.parallel_tool_calls !== false;
  }
  if (output) out.output = output;
  return out;
}

export type ResponsesMeta = { id: string; msgId: string; created: number; model: string };

/** `resp_…` and `msg_…` share the request ID's random part. */
export function responsesMeta(m: DoorMeta): ResponsesMeta {
  const tail = m.requestId.startsWith("req_") ? m.requestId.slice(4) : m.requestId;
  return { id: `resp_${tail}`, msgId: `msg_${tail}`, created: m.created, model: m.model };
}

type Status = "in_progress" | "completed" | "incomplete";

function usageJson(u: Usage | undefined) {
  const input = u ? u.input + u.cacheRead + u.cacheWrite : 0;
  const output = u?.output ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: u?.cacheRead ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: u?.reasoning ?? 0 },
    total_tokens: input + output,
  };
}

const textPart = (text: string) => ({ type: "output_text", text, annotations: [] });

const messageItem = (id: string, status: "in_progress" | "completed", content: unknown[]) => ({
  type: "message",
  id,
  status,
  role: "assistant",
  content,
});

/** The item ID of a function call: `fc_` and the call ID's random part. */
const callItemId = (c: ToolCall) => `fc_${c.id.replace(/^call_/, "")}`;

const callItem = (c: ToolCall, status: "in_progress" | "completed") => ({
  type: "function_call",
  id: callItemId(c),
  call_id: c.id,
  name: c.name,
  arguments: status === "completed" ? c.arguments : "",
  status,
});

/** The request's own settings, echoed back in the response as the API does. */
function settings(parsed: ParsedRequest | undefined) {
  const choice = parsed?.toolChoice;
  return {
    // Tools off: false, as before Phase 5; with tools, what the request asked for.
    parallel_tool_calls: parsed?.tools?.length ? parsed.parallelToolCalls !== false : false,
    tool_choice: !choice ? "auto" : choice.type === "tool" ? { type: "function", name: choice.name } : choice.type,
    tools: (parsed?.tools ?? []).map((t) => ({
      type: "function",
      name: t.name,
      description: t.description ?? null,
      parameters: t.parameters,
      strict: t.strict,
    })),
    text: {
      format:
        parsed?.output?.type === "json_schema"
          ? {
              type: "json_schema",
              name: parsed.output.name,
              schema: parsed.output.schema,
              strict: parsed.output.strict,
              ...(parsed.output.description ? { description: parsed.output.description } : {}),
            }
          : { type: parsed?.output?.type ?? "text" },
    },
  };
}

function responseJson(
  meta: ResponsesMeta,
  status: Status,
  output: unknown[],
  usage: ReturnType<typeof usageJson> | null,
  parsed: ParsedRequest | undefined,
) {
  const s = settings(parsed);
  return {
    id: meta.id,
    object: "response",
    created_at: meta.created,
    status,
    error: null,
    incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
    instructions: null,
    model: meta.model,
    output,
    parallel_tool_calls: s.parallel_tool_calls,
    tool_choice: s.tool_choice,
    tools: s.tools,
    store: false,
    temperature: null,
    top_p: null,
    text: s.text,
    metadata: {},
    usage,
  };
}

/** The finished response (the non-streamed body and the last streamed event). */
export function responseObject(meta: ResponsesMeta, answer: Answer, parsed?: ParsedRequest) {
  const status: Status = answer.finish === "length" ? "incomplete" : "completed";
  const output: unknown[] = [];
  if (answer.text || answer.toolCalls.length === 0)
    output.push(messageItem(meta.msgId, "completed", [textPart(answer.text)]));
  for (const c of answer.toolCalls) output.push(callItem(c, "completed"));
  return responseJson(meta, status, output, usageJson(answer.usage), parsed);
}

/** Turns internal events into the Responses API's named SSE events for one streamed response. */
export class ResponsesStreamWriter implements StreamWriter {
  private seq = 0;
  private started = false;
  private finished = false;
  private readonly items: unknown[] = [];
  private open: { id: string; index: number; text: string } | null = null;
  private messages = 0;
  private usage: Usage | undefined;

  constructor(
    private readonly meta: ResponsesMeta,
    private readonly parsed?: ParsedRequest,
  ) {}

  private event(type: string, fields: Record<string, unknown>): Uint8Array {
    return sseEvent(type, { type, sequence_number: this.seq++, ...fields });
  }

  private openMessage(out: Uint8Array[]): void {
    if (this.open) return;
    const id = this.messages === 0 ? this.meta.msgId : `${this.meta.msgId}_${this.messages}`;
    this.messages++;
    this.open = { id, index: this.items.length, text: "" };
    this.items.push(null);
    out.push(
      this.event("response.output_item.added", {
        output_index: this.open.index,
        item: messageItem(id, "in_progress", []),
      }),
      this.event("response.content_part.added", {
        item_id: id,
        output_index: this.open.index,
        content_index: 0,
        part: textPart(""),
      }),
    );
  }

  private closeMessage(out: Uint8Array[]): void {
    const o = this.open;
    if (!o) return;
    const ids = { item_id: o.id, output_index: o.index, content_index: 0 };
    const part = textPart(o.text);
    const item = messageItem(o.id, "completed", [part]);
    this.items[o.index] = item;
    out.push(
      this.event("response.output_text.done", { ...ids, text: o.text, logprobs: [] }),
      this.event("response.content_part.done", { ...ids, part }),
      this.event("response.output_item.done", { output_index: o.index, item }),
    );
    this.open = null;
  }

  frames(ev: CanonicalEvent): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (this.finished) return out;
    // A start that never came is sent before the first output, so clients always see the lifecycle.
    if (!this.started && (ev.type === "start" || ev.type === "text" || ev.type === "tool_call" || ev.type === "done")) {
      this.started = true;
      const response = responseJson(this.meta, "in_progress", [], null, this.parsed);
      out.push(this.event("response.created", { response }), this.event("response.in_progress", { response }));
    }
    if (ev.type === "text") {
      this.openMessage(out);
      const o = this.open!;
      o.text += ev.delta;
      out.push(
        this.event("response.output_text.delta", {
          item_id: o.id,
          output_index: o.index,
          content_index: 0,
          delta: ev.delta,
          logprobs: [],
        }),
      );
    }
    // A call is sent whole, once it has passed the output check.
    if (ev.type === "tool_call") {
      this.closeMessage(out);
      const c = ev.call;
      const index = this.items.length;
      const item = callItem(c, "completed");
      this.items.push(item);
      const ids = { item_id: callItemId(c), output_index: index };
      out.push(
        this.event("response.output_item.added", { output_index: index, item: callItem(c, "in_progress") }),
        this.event("response.function_call_arguments.delta", { ...ids, delta: c.arguments }),
        this.event("response.function_call_arguments.done", { ...ids, name: c.name, arguments: c.arguments }),
        this.event("response.output_item.done", { output_index: index, item }),
      );
    }
    if (ev.type === "usage") this.usage = ev.usage;
    if (ev.type === "done") {
      this.finished = true;
      if (this.items.length === 0) this.openMessage(out);
      this.closeMessage(out);
      const status: Status = ev.finish === "length" ? "incomplete" : "completed";
      const response = responseJson(this.meta, status, this.items, usageJson(this.usage), this.parsed);
      // The API ends a truncated response with `response.incomplete`, everything else with `response.completed`.
      out.push(this.event(status === "incomplete" ? "response.incomplete" : "response.completed", { response }));
    }
    return out;
  }

  error(e: GatewayError): Uint8Array[] {
    this.finished = true;
    return [
      sseEvent("error", {
        type: "error",
        code: e.kind,
        message: e.message,
        param: e.param ?? null,
        sapi_error_kind: e.kind,
        sequence_number: this.seq++,
      }),
    ];
  }
}

export const responsesDoor: Door = {
  name: "responses",
  parse: parseResponsesRequest,
  complete: (meta, parsed, answer) => responseObject(responsesMeta(meta), answer, parsed),
  stream: (meta, parsed) => new ResponsesStreamWriter(responsesMeta(meta), parsed),
  errorBody: openAiError,
};
