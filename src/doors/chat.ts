/**
 * OpenAI Chat Completions entry point (plan §8). Translates the request into the internal format
 * and the internal events back into OpenAI's JSON or SSE shapes.
 *
 * Text chat, function tools (`tools`, `tool_choice` including `allowed_tools`,
 * `parallel_tool_calls`) and JSON output (`response_format` `json_object` or `json_schema`).
 * sapi never runs a tool: calls go back to the caller, and results come back as `tool` messages.
 * Images, audio, custom tools, the legacy `functions` and hosted web search are refused with a
 * clear 400. Parameters the provider can't honour are dropped and listed in
 * `x-sapi-ignored-params`, or refused when `strict_params` is on.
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
import { invalidRequest, SSE_DONE, safeName, sse, unhandledParams } from "./common.ts";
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

const TextPart = z.looseObject({ type: z.literal("text"), text: z.string() });
const Content = z.union([z.string(), z.array(z.looseObject({ type: z.string() })), z.null()]);

const HistoryToolCall = z.looseObject({
  id: z.unknown(),
  type: z.string().optional(),
  function: z.looseObject({ name: z.unknown(), arguments: z.unknown() }).optional(),
});

const Message = z.looseObject({
  role: z.enum(["system", "developer", "user", "assistant", "tool", "function"]),
  content: Content.optional(),
  name: z.string().max(64).optional(),
  tool_calls: z.array(HistoryToolCall).max(256).nullish(),
  tool_call_id: z.unknown().optional(),
  function_call: z.unknown().optional(),
});

const Tool = z.looseObject({
  type: z.string(),
  function: z
    .looseObject({
      name: z.unknown(),
      description: z.unknown().optional(),
      parameters: z.unknown().optional(),
      strict: z.boolean().nullish(),
    })
    .optional(),
});

const ChatRequest = z.looseObject({
  model: z.string().min(1).max(200),
  messages: z.array(Message).min(1).max(2000),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({ include_usage: z.boolean().optional() }).nullish(),
  n: z.number().int().nullish(),
  tools: z.array(Tool).max(1000).nullish(),
  tool_choice: z.unknown().optional(),
  parallel_tool_calls: z.boolean().nullish(),
  functions: z.array(z.unknown()).nullish(),
  function_call: z.unknown().optional(),
  response_format: z.looseObject({ type: z.string(), json_schema: z.looseObject({}).optional() }).nullish(),
  modalities: z.array(z.string()).nullish(),
  audio: z.unknown().optional(),
  web_search_options: z.unknown().optional(),
});

/** Accepted, but the provider can't honour them: listed back to the caller. */
const IGNORABLE = new Set([
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "seed",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "user",
  "metadata",
  "store",
  "service_tier",
  "reasoning_effort",
  "prediction",
  "verbosity",
  "safety_identifier",
  "prompt_cache_key",
]);
const HANDLED = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "n",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "functions",
  "function_call",
  "response_format",
  "modalities",
]);

export type ParsedChat = ParsedRequest & { includeUsage: boolean };

function textOf(content: z.infer<typeof Content> | undefined, where: string): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const p of content) {
    const t = TextPart.safeParse(p);
    if (!t.success) {
      throw new GatewayError(
        "bad_request",
        `Only text content is supported by this provider (${where} has a "${safeName(p.type)}" part).`,
        {
          param: "messages",
        },
      );
    }
    parts.push(t.data.text);
  }
  return parts.join("\n");
}

function parseTools(raw: z.infer<typeof Tool>[] | null | undefined): ToolSpec[] {
  if (!raw) return [];
  const tools = raw.map((t, i) => {
    const where = `tools[${i}]`;
    if (t.type === "custom") throw customToolError(where);
    if (t.type !== "function") throw hostedToolError(t.type, where);
    if (!t.function)
      throw new GatewayError("bad_request", `Invalid request: ${where}.function is required.`, { param: where });
    return toolSpec(
      {
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
        strict: t.function.strict ?? false,
      },
      where,
    );
  });
  return checkToolSet(tools);
}

/** `tool_choice` in Chat Completions form. May narrow the tool list (`allowed_tools`). */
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
  if (c.data.type === "function") {
    const f = z.looseObject({ name: z.unknown() }).safeParse(obj.function);
    return { tools, choice: namedChoice(tools, f.success ? f.data.name : undefined, param) };
  }
  if (c.data.type === "allowed_tools") {
    const a = z
      .looseObject({
        mode: z.enum(["auto", "required"]),
        tools: z
          .array(z.looseObject({ type: z.string(), function: z.looseObject({ name: z.unknown() }).optional() }))
          .max(1000),
      })
      .safeParse(obj.allowed_tools);
    if (!a.success) throw new GatewayError("bad_request", "Invalid request: tool_choice.allowed_tools.", { param });
    for (const t of a.data.tools) if (t.type !== "function") throw hostedToolError(t.type, param);
    const subset = allowedSubset(
      tools,
      a.data.tools.map((t) => t.function?.name),
      param,
    );
    return { tools: subset, choice: { type: a.data.mode } };
  }
  if (c.data.type === "custom") throw customToolError(param);
  throw hostedToolError(c.data.type, param);
}

function parseFormat(raw: z.infer<typeof ChatRequest>["response_format"]): OutputSpec | undefined {
  if (!raw || raw.type === "text") return undefined;
  if (raw.type === "json_object") return { type: "json_object" };
  if (raw.type === "json_schema") {
    if (!raw.json_schema)
      throw new GatewayError("bad_request", "Invalid request: response_format.json_schema is required.", {
        param: "response_format",
      });
    return jsonSchemaOutput(raw.json_schema, "response_format.json_schema");
  }
  throw new GatewayError("bad_request", `response_format "${safeName(raw.type)}" isn't supported.`, {
    param: "response_format",
  });
}

export function parseChatRequest(body: unknown, strictParams: boolean): ParsedChat {
  const r = ChatRequest.safeParse(body);
  if (!r.success) throw invalidRequest(r.error);
  const req = r.data;
  if (req.n !== undefined && req.n !== null && req.n !== 1)
    throw new GatewayError("bad_request", "Only n = 1 is supported.", { param: "n" });
  if ((req.functions && req.functions.length > 0) || (req.function_call !== undefined && req.function_call !== null)) {
    throw new GatewayError(
      "bad_request",
      "The legacy functions and function_call parameters aren't supported; use tools and tool_choice.",
      { param: req.functions?.length ? "functions" : "function_call" },
    );
  }
  if (req.modalities?.some((m) => m !== "text") || req.audio !== undefined) {
    throw new GatewayError("bad_request", "Only text output is supported.", { param: "modalities" });
  }
  if (req.web_search_options !== undefined) {
    throw new GatewayError("bad_request", "Hosted web search isn't supported.", { param: "web_search_options" });
  }
  const declared = parseTools(req.tools);
  const { tools, choice } = parseChoice(req.tool_choice, declared);
  const output = parseFormat(req.response_format);

  const unknownOrIgnored = unhandledParams(body, HANDLED, strictParams);

  const systemParts: string[] = [];
  const messages: CanonicalMessage[] = [];
  req.messages.forEach((m, i) => {
    const where = `messages[${i}]`;
    if (m.role === "function" || (m.function_call !== undefined && m.function_call !== null)) {
      throw new GatewayError("bad_request", "Legacy function messages aren't supported; use tool messages.", {
        param: where,
      });
    }
    if (m.role === "tool") {
      messages.push({
        role: "tool",
        callId: checkedCallId(m.tool_call_id, `${where}.tool_call_id`),
        name: "",
        text: textOf(m.content, where),
      });
      return;
    }
    const text = textOf(m.content, where);
    if (m.role === "system" || m.role === "developer") systemParts.push(text);
    else if (m.role === "assistant") {
      const calls: ToolCall[] = (m.tool_calls ?? []).map((c, j) => {
        const at = `${where}.tool_calls[${j}]`;
        if (c.type !== undefined && c.type !== "function") throw customToolError(at);
        return historyCall(c.id, c.function?.name, c.function?.arguments, at);
      });
      messages.push(calls.length ? { role: "assistant", text, toolCalls: calls } : { role: "assistant", text });
    } else messages.push({ role: "user", text });
  });
  if (messages.length === 0)
    throw new GatewayError("bad_request", "At least one user message is required.", { param: "messages" });
  checkConversation(messages, "messages");
  const out: ParsedChat = {
    alias: req.model,
    messages,
    stream: req.stream === true,
    includeUsage: req.stream_options?.include_usage === true,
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

/** Is this a parameter we knowingly drop (vs. one we've never heard of)? Used for docs and tests. */
export function isIgnorable(name: string): boolean {
  return IGNORABLE.has(name);
}

export type ChatMeta = { id: string; created: number; model: string };

const chatMeta = (m: DoorMeta): ChatMeta => ({
  id: `chatcmpl-${m.requestId.slice(4)}`,
  created: m.created,
  model: m.model,
});

function usageJson(u: Usage | undefined) {
  if (!u) return undefined;
  const prompt = u.input + u.cacheRead + u.cacheWrite;
  return {
    prompt_tokens: prompt,
    completion_tokens: u.output,
    total_tokens: prompt + u.output,
    prompt_tokens_details: { cached_tokens: u.cacheRead },
    completion_tokens_details: { reasoning_tokens: u.reasoning },
  };
}

const toolCallJson = (c: ToolCall) => ({
  id: c.id,
  type: "function",
  function: { name: c.name, arguments: c.arguments },
});

export function completionJson(meta: ChatMeta, answer: Answer) {
  const calls = answer.toolCalls;
  const message: Record<string, unknown> = {
    role: "assistant",
    content: calls.length && !answer.text ? null : answer.text,
    refusal: null,
  };
  if (calls.length) message.tool_calls = calls.map(toolCallJson);
  return {
    id: meta.id,
    object: "chat.completion",
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, message, logprobs: null, finish_reason: answer.finish }],
    usage: usageJson(answer.usage) ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    system_fingerprint: null,
  };
}

function chunk(meta: ChatMeta, delta: Record<string, unknown>, finish: FinishReason | null) {
  return {
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    system_fingerprint: null,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
  };
}

/** Turns internal events into SSE frames for one streamed completion. */
export class ChatStreamWriter implements StreamWriter {
  private started = false;
  private usage: Usage | undefined;
  private calls = 0;

  constructor(
    private readonly meta: ChatMeta,
    private readonly includeUsage: boolean,
  ) {}

  setModel(model: string): void {
    this.meta.model = model;
  }

  frames(ev: CanonicalEvent): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (!this.started && (ev.type === "text" || ev.type === "tool_call" || ev.type === "done")) {
      this.started = true;
      out.push(sse(chunk(this.meta, { role: "assistant", content: "" }, null)));
    }
    if (ev.type === "text") out.push(sse(chunk(this.meta, { content: ev.delta }, null)));
    // A call is sent whole, once it has passed the output check: id, name and all its arguments.
    if (ev.type === "tool_call")
      out.push(sse(chunk(this.meta, { tool_calls: [{ index: this.calls++, ...toolCallJson(ev.call) }] }, null)));
    if (ev.type === "usage") this.usage = ev.usage;
    if (ev.type === "done") {
      out.push(sse(chunk(this.meta, {}, ev.finish)));
      if (this.includeUsage) {
        out.push(
          sse({
            id: this.meta.id,
            object: "chat.completion.chunk",
            created: this.meta.created,
            model: this.meta.model,
            system_fingerprint: null,
            choices: [],
            usage: usageJson(this.usage),
          }),
        );
      }
      out.push(SSE_DONE);
    }
    return out;
  }

  error(e: GatewayError): Uint8Array[] {
    return [sse(openAiError(e))];
  }
}

const OPENAI_TYPE: Partial<Record<ErrorKind, string>> = {
  unauthorized: "authentication_error",
  forbidden: "permission_error",
  bad_request: "invalid_request_error",
  not_found: "invalid_request_error",
  payload_too_large: "invalid_request_error",
  unsupported_media_type: "invalid_request_error",
  rate_limited: "rate_limit_error",
  client_budget_exceeded: "rate_limit_error",
  provider_window_exhausted: "rate_limit_error",
};

/** OpenAI-shaped error body with sapi's own kind added. */
export function openAiError(e: GatewayError) {
  return {
    error: {
      message: e.message,
      type: OPENAI_TYPE[e.kind] ?? "api_error",
      param: e.param ?? null,
      code: e.kind,
      sapi_error_kind: e.kind,
    },
  };
}

export const chatDoor: Door = {
  name: "chat",
  parse: parseChatRequest,
  complete: (meta, _parsed, answer) => completionJson(chatMeta(meta), answer),
  stream: (meta, parsed) => new ChatStreamWriter(chatMeta(meta), parsed.includeUsage === true),
  errorBody: openAiError,
};
