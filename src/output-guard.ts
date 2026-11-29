/**
 * The output check (ARI-42 OUT-1): the one stage between every provider adapter and every door.
 * Whatever the provider, nothing reaches the caller until it has passed here:
 *
 *   - a tool call must name a tool the caller declared, follow its tool choice (none, required,
 *     one named tool) and the parallel-calls setting, and carry arguments that are a JSON object
 *     matching that tool's own schema;
 *   - a JSON answer (`json_object` or `json_schema`) is held until it is complete, then must
 *     parse as an object and, with a schema, match it;
 *   - sapi gives every call its own ID: the model never picks one;
 *   - calls are sent only once the whole answer has passed, so either every call in it reaches
 *     the caller or none does (and text is held too when a call is required).
 *
 * Anything else fails the request with 502 `invalid_output`, and none of the bad output is sent,
 * streamed or not. sapi doesn't retry: that would spend a second subscription request without
 * the caller knowing. Messages name the tool and the schema path, never the value.
 *
 * The schema checks run in the output-check worker (`src/output-check.ts`), so a hostile
 * pattern in a client's schema can't stall the gateway.
 */
import type { CanonicalEvent, CanonicalRequest, ToolCall, ToolSpec } from "./canonical.ts";
import { GatewayError, newId } from "./canonical.ts";
import { usesTools, wantsJson } from "./doors/tools.ts";
import type { JsonSchema, Problem } from "./json-schema.ts";
import type { OutputChecker } from "./output-check.ts";

/** A JSON answer or one call's arguments, at most. */
export const MAX_JSON_CHARS = 1024 * 1024;

/** What the guard saw, for the request's log row: checked tool names only, never arguments. */
export type GuardLog = { called: string[] };

export function invalidOutput(what: string): GatewayError {
  return new GatewayError("invalid_output", `The model's answer didn't pass sapi's output check: ${what}.`);
}

const where = (p: Problem) => (p.path === "$" ? `the value ${p.message}` : `${p.path.slice(2)} ${p.message}`);

/** The call ID format each door's clients expect. */
export function newCallId(door: CanonicalRequest["door"]): string {
  return newId(door === "messages" ? "toolu" : "call");
}

function parseObject(text: string): Record<string, unknown> | null {
  if (text.length > MAX_JSON_CHARS) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function checkOne(checker: OutputChecker, schema: JsonSchema, value: unknown): Promise<Problem | null> {
  const [p] = await checker.check([{ schema, value }]);
  return p ?? null;
}

export async function* guardOutput(
  req: CanonicalRequest,
  events: AsyncIterable<CanonicalEvent>,
  checker: OutputChecker,
  log: GuardLog = { called: [] },
): AsyncGenerator<CanonicalEvent> {
  const tools: ToolSpec[] = usesTools(req) ? (req.tools ?? []) : [];
  const choice = tools.length ? (req.toolChoice ?? { type: "auto" }) : { type: "none" as const };
  const output = wantsJson(req) ? req.output : undefined;
  const parallel = req.parallelToolCalls !== false;
  // Text is held back when it is JSON (checked whole) or when a call is required (the answer
  // fails without one, and nothing of a failed answer is sent).
  const holdText = output !== undefined || choice.type === "required" || choice.type === "tool";
  // Calls are checked as they arrive but sent only once the whole answer has passed: either
  // every call in it reaches the caller, or none does.
  const calls: ToolCall[] = [];
  let held = "";
  let progressSent = false;
  const progress = (): CanonicalEvent[] => {
    if (progressSent) return [];
    progressSent = true;
    return [{ type: "progress" }];
  };

  for await (const ev of events) {
    if (ev.type === "text") {
      if (!holdText) {
        yield ev;
        continue;
      }
      held += ev.delta;
      if (held.length > MAX_JSON_CHARS) throw invalidOutput("the answer is larger than 1 MB");
      yield* progress();
      continue;
    }
    if (ev.type === "tool_call") {
      const raw = ev.call;
      if (tools.length === 0) throw invalidOutput("the model called a tool, but no tools were offered");
      const tool = tools.find((t) => t.name === raw.name);
      if (!tool) throw invalidOutput("the model called a tool that isn't in tools");
      if (choice.type === "tool" && raw.name !== choice.name)
        throw invalidOutput(`the model called ${raw.name}, not the tool tool_choice named`);
      if (!parallel && calls.length > 0)
        throw invalidOutput("the model made more than one tool call with parallel tool calls off");
      const args = parseObject(raw.arguments);
      if (!args) throw invalidOutput(`the arguments of the call to ${tool.name} aren't a JSON object`);
      const problem = await checkOne(checker, tool.parameters, args);
      if (problem) throw invalidOutput(`in the call to ${tool.name}, ${where(problem)}`);
      calls.push({ id: newCallId(req.door), name: tool.name, arguments: raw.arguments });
      yield* progress();
      continue;
    }
    if (ev.type === "done") {
      if ((choice.type === "required" || choice.type === "tool") && calls.length === 0)
        throw invalidOutput("tool_choice required a tool call and the model made none");
      let text = held;
      if (output && calls.length === 0) {
        if (ev.finish === "length") throw invalidOutput("the JSON answer was cut off before it was complete");
        const value = parseObject(held.trim());
        if (!value) throw invalidOutput("the answer isn't a JSON object");
        if (output.type === "json_schema") {
          const problem = await checkOne(checker, output.schema, value);
          if (problem) throw invalidOutput(`against the ${output.name} schema, ${where(problem)}`);
        }
        text = held.trim();
      } else if (output) {
        // Calls instead of an answer: any JSON text alongside them isn't the answer.
        text = "";
      }
      if (text) yield { type: "text", delta: text };
      for (const call of calls) {
        log.called.push(call.name);
        yield { type: "tool_call", call };
      }
      yield { type: "done", finish: calls.length ? "tool_calls" : ev.finish };
      return;
    }
    yield ev;
  }
}
