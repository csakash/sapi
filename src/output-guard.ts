/**
 * The output check (ARI-42 OUT-1): the one stage between every provider adapter and every door.
 * Whatever the provider, no tool call and no JSON answer reaches the caller until it has passed
 * here:
 *
 *   - a tool call must name a tool the caller declared, follow its tool choice (none, required,
 *     one named tool) and the parallel-calls setting, and carry arguments that are a JSON object
 *     matching that tool's own schema; an answer may hold at most 128 calls;
 *   - a JSON answer (`json_object` or `json_schema`) is held until it is complete, then must
 *     parse as an object and, with a schema, match it;
 *   - sapi gives every call its own ID: the model never picks one;
 *   - calls are sent only once the whole answer has passed, so either every call in it reaches
 *     the caller or none does.
 *
 * Anything else fails the request with `invalid_output`, and nothing of the failed calls or the
 * failed JSON is sent. A non-streamed request gets HTTP 502. A streamed one has already been
 * answered 200 when the provider's output began, so it gets the error as an event in the stream
 * instead, in its door's format. Plain text is held back only when it is the JSON answer or a
 * tool call is required. With tools optional it streams as it comes, so a caller can see text
 * that came before a call that then fails; holding it would turn off streaming for every app
 * that offers tools. sapi doesn't retry: that would spend a second subscription request without
 * the caller knowing. Messages name the tool and the schema path, never the value.
 *
 * The schema checks for one answer run as one batch, with one time budget, in the output-check
 * worker pool (`src/output-check.ts`), so a hostile pattern in a client's schema can't stall the
 * gateway, and one app's slow schemas can't hold up another app's checks for longer than one
 * budget. An aborted request's checks are dropped.
 */
import type { CanonicalEvent, CanonicalRequest, ToolCall, ToolSpec } from "./canonical.ts";
import { GatewayError, newId } from "./canonical.ts";
import { usesTools, wantsJson } from "./doors/tools.ts";
import type { Problem } from "./json-schema.ts";
import type { Check, OutputChecker } from "./output-check.ts";

/** A JSON answer or one call's arguments, at most. */
export const MAX_JSON_CHARS = 1024 * 1024;
/** Tool calls in one answer, at most. */
export const MAX_CALLS_PER_ANSWER = 128;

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

export type GuardOptions = {
  log?: GuardLog;
  /** The request's signal: when it is aborted, its queued or running checks are dropped. */
  signal?: AbortSignal;
};

export async function* guardOutput(
  req: CanonicalRequest,
  events: AsyncIterable<CanonicalEvent>,
  checker: OutputChecker,
  opts: GuardOptions = {},
): AsyncGenerator<CanonicalEvent> {
  const log = opts.log ?? { called: [] };
  const tools: ToolSpec[] = usesTools(req) ? (req.tools ?? []) : [];
  const choice = tools.length ? (req.toolChoice ?? { type: "auto" }) : { type: "none" as const };
  const output = wantsJson(req) ? req.output : undefined;
  const parallel = req.parallelToolCalls !== false;
  // Text is held back when it is JSON (checked whole) or when a call is required (the answer
  // fails without one, so nothing of it should go out before that is known).
  const holdText = output !== undefined || choice.type === "required" || choice.type === "tool";
  // Calls get the cheap checks as they arrive; their arguments are checked against the schemas
  // at the end, all in one batch, and they are sent only if the whole answer passed.
  const pending: Array<{ tool: ToolSpec; args: Record<string, unknown>; raw: string }> = [];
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
      if (!parallel && pending.length > 0)
        throw invalidOutput("the model made more than one tool call with parallel tool calls off");
      if (pending.length >= MAX_CALLS_PER_ANSWER)
        throw invalidOutput(`the model made more than ${MAX_CALLS_PER_ANSWER} tool calls in one answer`);
      const args = parseObject(raw.arguments);
      if (!args) throw invalidOutput(`the arguments of the call to ${tool.name} aren't a JSON object`);
      pending.push({ tool, args, raw: raw.arguments });
      yield* progress();
      continue;
    }
    if (ev.type === "done") {
      if ((choice.type === "required" || choice.type === "tool") && pending.length === 0)
        throw invalidOutput("tool_choice required a tool call and the model made none");
      let text = held;
      let json: Record<string, unknown> | undefined;
      if (output && pending.length === 0) {
        if (ev.finish === "length") throw invalidOutput("the JSON answer was cut off before it was complete");
        const value = parseObject(held.trim());
        if (!value) throw invalidOutput("the answer isn't a JSON object");
        json = value;
        text = held.trim();
      } else if (output) {
        // Calls instead of an answer: any JSON text alongside them isn't the answer.
        text = "";
      }
      // One batch, one budget: every call's arguments, and the JSON answer.
      const checks: Check[] = pending.map((p) => ({ schema: p.tool.parameters, value: p.args }));
      if (json && output?.type === "json_schema") checks.push({ schema: output.schema, value: json });
      const problems = await checker.check(checks, {
        key: req.clientId,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      problems.forEach((problem, i) => {
        if (!problem) return;
        if (i < pending.length) throw invalidOutput(`in the call to ${pending[i]!.tool.name}, ${where(problem)}`);
        if (output?.type === "json_schema") throw invalidOutput(`against the ${output.name} schema, ${where(problem)}`);
      });
      const calls: ToolCall[] = pending.map((p) => ({ id: newCallId(req.door), name: p.tool.name, arguments: p.raw }));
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
