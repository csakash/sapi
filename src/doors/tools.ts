/**
 * What the three doors share for tool calling and JSON output (Phase 5): checking the tools a
 * client declares, its tool choice and output format, and the tool calls and results in its
 * conversation. Every door turns its own API's shapes into these, so every provider sees one
 * format.
 *
 * sapi never runs a tool. Only function tools are accepted; tools the provider would run itself
 * (web search, code execution, MCP connectors, …) are refused at the door, so no provider ever
 * runs one on sapi's behalf either.
 */
import type { CanonicalMessage, OutputSpec, ToolCall, ToolChoice, ToolSpec } from "../canonical.ts";
import { GatewayError } from "../canonical.ts";
import { checkSchema, type JsonSchema } from "../json-schema.ts";
import { safeName } from "./common.ts";

/** Tool names: the rule both OpenAI and Anthropic apply. Safe to show and to log. */
export const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Tool call IDs a client may send back: plain, bounded tokens. */
export const CALL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_TOOLS = 128;
export const MAX_DESCRIPTION_CHARS = 16_384;
/** All declared schemas together. */
export const MAX_TOOL_SCHEMA_BYTES = 512 * 1024;
const MAX_ARGUMENTS_CHARS = 1024 * 1024;

const bad = (message: string, param: string) => new GatewayError("bad_request", message, { param });

/**
 * The `claude` CLI's own answer tool is called StructuredOutput, and sapi reads a block of that
 * name as its envelope, so a caller's tool can't have it (any case) with any provider.
 */
export const RESERVED_TOOL_NAME = "StructuredOutput";

/** A tool name, checked: the shared pattern, and not the reserved name. */
function toolName(name: unknown, where: string): string {
  if (typeof name !== "string" || !TOOL_NAME_RE.test(name))
    throw bad(`Invalid request: ${where}: a tool name is 1-64 letters, digits, "_" or "-".`, where);
  if (name.toLowerCase() === RESERVED_TOOL_NAME.toLowerCase())
    throw bad(
      `Invalid request: ${where}: the tool name "${RESERVED_TOOL_NAME}" is reserved (the claude CLI uses it for its own answers). Give the tool another name.`,
      where,
    );
  return name;
}

/** One function tool, checked. `where` names it in errors, e.g. "tools[2]". */
export function toolSpec(
  raw: { name: unknown; description?: unknown; parameters?: unknown; strict?: unknown },
  where: string,
): ToolSpec {
  const spec: ToolSpec = {
    name: toolName(raw.name, where),
    parameters:
      raw.parameters === undefined || raw.parameters === null
        ? { type: "object", properties: {} }
        : checkSchema(raw.parameters, `${where}.parameters`, { rootMustBeObject: true }),
    strict: raw.strict === true,
  };
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== "string")
      throw bad(`Invalid request: ${where}.description: expected a string.`, where);
    if (raw.description.length > MAX_DESCRIPTION_CHARS)
      throw bad(`Invalid request: ${where}.description: longer than ${MAX_DESCRIPTION_CHARS} characters.`, where);
    if (raw.description) spec.description = raw.description;
  }
  return spec;
}

/** The whole tool list: at most 128, unique names, bounded total size. */
export function checkToolSet(tools: ToolSpec[], param = "tools"): ToolSpec[] {
  if (tools.length > MAX_TOOLS) throw bad(`At most ${MAX_TOOLS} tools can be declared.`, param);
  const seen = new Set<string>();
  let bytes = 0;
  for (const t of tools) {
    if (seen.has(t.name)) throw bad(`Two tools are named "${t.name}"; tool names must be unique.`, param);
    seen.add(t.name);
    bytes += JSON.stringify(t.parameters).length;
  }
  if (bytes > MAX_TOOL_SCHEMA_BYTES) throw bad("The tools' schemas are too large together.", param);
  return tools;
}

/** A tool the provider would run itself: always refused. */
export function hostedToolError(type: string, param: string): GatewayError {
  return bad(
    `Only function tools are supported: "${safeName(type)}" would be run by the provider, and sapi never runs tools or lets a provider run them.`,
    param,
  );
}

export function customToolError(param: string): GatewayError {
  return bad("Custom (free-form) tools aren't supported; declare a function tool with a JSON Schema.", param);
}

/** A named choice must name a declared tool. */
export function namedChoice(tools: ToolSpec[], name: unknown, param: string): ToolChoice {
  if (typeof name !== "string" || !tools.some((t) => t.name === name))
    throw bad("tool_choice names a tool that isn't in tools.", param);
  return { type: "tool", name };
}

/** `allowed_tools`: keep only the listed tools (each must be declared). */
export function allowedSubset(tools: ToolSpec[], names: unknown[], param: string): ToolSpec[] {
  const want = new Set<string>();
  for (const n of names) {
    if (typeof n !== "string" || !tools.some((t) => t.name === n))
      throw bad("tool_choice.allowed_tools names a tool that isn't in tools.", param);
    want.add(n);
  }
  if (want.size === 0) throw bad("tool_choice.allowed_tools lists no tools.", param);
  return tools.filter((t) => want.has(t.name));
}

/** A JSON Schema answer format, checked. */
export function jsonSchemaOutput(
  raw: { name?: unknown; schema?: unknown; strict?: unknown; description?: unknown },
  where: string,
): OutputSpec {
  const name = typeof raw.name === "string" && raw.name ? raw.name : "response";
  if (!TOOL_NAME_RE.test(name))
    throw bad(`Invalid request: ${where}.name: a format name is 1-64 letters, digits, "_" or "-".`, where);
  if (raw.schema === undefined || raw.schema === null)
    throw bad(`Invalid request: ${where}.schema: a JSON Schema is required.`, where);
  const out: OutputSpec = {
    type: "json_schema",
    name,
    schema: checkSchema(raw.schema, `${where}.schema`, { rootMustBeObject: true }) as JsonSchema,
    strict: raw.strict === true,
  };
  if (typeof raw.description === "string" && raw.description) {
    if (raw.description.length > MAX_DESCRIPTION_CHARS)
      throw bad(`Invalid request: ${where}.description: longer than ${MAX_DESCRIPTION_CHARS} characters.`, where);
    out.description = raw.description;
  }
  return out;
}

/** A call ID the client sent back (it came from sapi or from another provider). */
export function callId(v: unknown, where: string): string {
  if (typeof v !== "string" || !CALL_ID_RE.test(v))
    throw bad(`Invalid request: ${where}: a tool call ID is 1-128 letters, digits, "_" or "-".`, where);
  return v;
}

/** Earlier tool-call arguments sent back by the client: JSON text, kept as it was sent. */
export function argumentsText(v: unknown, where: string): string {
  const text =
    typeof v === "string" ? v : v !== null && typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : null;
  if (text === null) throw bad(`Invalid request: ${where}: tool call arguments must be a JSON object.`, where);
  if (text.length > MAX_ARGUMENTS_CHARS)
    throw bad(`Invalid request: ${where}: tool call arguments are too large.`, where);
  return text;
}

/** An earlier call in the conversation, as the client sent it back. */
export function historyCall(id: unknown, name: unknown, args: unknown, where: string): ToolCall {
  return {
    id: callId(id, `${where}.id`),
    name: toolName(name, where),
    arguments: argumentsText(args, `${where}.arguments`),
  };
}

/**
 * Check a conversation once it is in internal form: call IDs are unique, every tool result
 * answers a call made earlier in it (its tool name is filled in from that call), and it ends
 * with a user message or a tool result.
 */
export function checkConversation(messages: CanonicalMessage[], param: string): void {
  const calls = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const c of m.toolCalls ?? []) {
        if (calls.has(c.id)) throw bad("Two tool calls in the conversation have the same ID.", param);
        calls.set(c.id, c.name);
      }
    } else if (m.role === "tool") {
      const name = calls.get(m.callId);
      if (!name) throw bad("A tool result answers a tool call that isn't earlier in the conversation.", param);
      m.name = name;
    }
  }
  if (!messages.some((m) => m.role === "user")) throw bad("At least one user message is required.", param);
  const last = messages[messages.length - 1]!;
  if (last.role !== "user" && last.role !== "tool")
    throw bad("The last message must be from the user or a tool result.", param);
}

/** True when the request uses tools or JSON output (Phase 5 paths), for logs and templates. */
export function usesTools(r: { tools?: ToolSpec[]; toolChoice?: ToolChoice }): boolean {
  return (r.tools?.length ?? 0) > 0 && r.toolChoice?.type !== "none";
}

export function wantsJson(r: { output?: OutputSpec }): boolean {
  return r.output !== undefined && r.output.type !== "text";
}
