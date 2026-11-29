/**
 * A deterministic local provider for tests and the install e2e (plan §17). It makes no network
 * calls and runs no processes. Behaviour comes from the model ID:
 *
 *   fake-echo-1   replies "echo: <last user message>" in a few chunks
 *   fake-slow-1   streams 100 chunks, 50 ms apart (kill-switch and disconnect tests)
 *   fake-error-1  fails with an upstream error after starting
 *   fake-tools-1  with tools: calls the forced tool (or the first one) with arguments built from
 *                 its schema; after a tool result, answers "result: <tool text>". A JSON answer
 *                 is built from the output schema. A last user message starting with "!" asks for
 *                 bad output, to prove the output check: "!undeclared", "!badargs", "!notjson",
 *                 "!two" (two calls), "!text" (no call), "!badjson" (JSON that breaks the schema).
 *
 * Its tool calls are unchecked, like any provider's: the gateway's output check validates them.
 */
import type { CanonicalEvent, CanonicalRequest, LimitWindow, ToolSpec } from "../../canonical.ts";
import { GatewayError } from "../../canonical.ts";
import { type JsonSchema, resolveRef } from "../../json-schema.ts";
import type { ProviderAdapter, ProviderManifest, Readiness } from "../types.ts";

export const fakeManifest: ProviderManifest = {
  id: "fake",
  kind: "local",
  displayName: "Fake provider (tests)",
  egressHosts: [],
  modelIdPattern: /^fake-[a-z0-9-]+$/,
  supports: { tools: "native", jsonSchema: true, vision: false, params: [] },
  limitModel: "none",
  bom: { component: "built-in fake provider" },
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal.aborted) return rej(signal.reason);
    const t = setTimeout(res, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        rej(signal.reason);
      },
      { once: true },
    );
  });

/** A small value that fits a schema (the common keywords only; enough for tests). */
export function exampleFor(schema: JsonSchema, root: JsonSchema = schema, depth = 0): unknown {
  if (typeof schema === "boolean" || depth > 16) return {};
  const s = schema as Record<string, unknown>;
  if (typeof s.$ref === "string") {
    const target = resolveRef(root, s.$ref);
    return target === undefined ? {} : exampleFor(target, root, depth + 1);
  }
  if (Object.hasOwn(s, "const")) return s.const;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  for (const k of ["anyOf", "oneOf", "allOf"]) {
    const l = s[k];
    if (Array.isArray(l) && l.length) return exampleFor(l[0] as JsonSchema, root, depth + 1);
  }
  const type = Array.isArray(s.type) ? (s.type.find((t) => t !== "null") ?? s.type[0]) : s.type;
  switch (type) {
    case "string": {
      if (s.format === "date") return "2026-01-01";
      if (s.format === "date-time") return "2026-01-01T00:00:00Z";
      if (s.format === "email") return "someone@example.com";
      const min = typeof s.minLength === "number" ? s.minLength : 1;
      return "x".repeat(Math.max(1, min));
    }
    case "integer":
    case "number": {
      const min = typeof s.minimum === "number" ? s.minimum : Number.NEGATIVE_INFINITY;
      const max = typeof s.maximum === "number" ? s.maximum : Number.POSITIVE_INFINITY;
      if (min <= 1 && 1 <= max) return 1;
      return Number.isFinite(min) ? Math.ceil(min) : Math.floor(max);
    }
    case "boolean":
      return true;
    case "null":
      return null;
    case "array": {
      const n = typeof s.minItems === "number" ? s.minItems : 0;
      const item = (s.items ?? {}) as JsonSchema;
      return Array.from({ length: n }, () => exampleFor(item, root, depth + 1));
    }
    default: {
      const props = (s.properties ?? {}) as Record<string, JsonSchema>;
      const required = Array.isArray(s.required) ? (s.required as string[]) : Object.keys(props);
      const out: Record<string, unknown> = {};
      for (const k of required) out[k] = Object.hasOwn(props, k) ? exampleFor(props[k]!, root, depth + 1) : "x";
      return out;
    }
  }
}

function toolEvents(req: CanonicalRequest): CanonicalEvent[] {
  const last = req.messages[req.messages.length - 1]!;
  const tools = req.toolChoice?.type === "none" ? [] : (req.tools ?? []);
  const forced = req.toolChoice?.type === "tool" ? req.toolChoice.name : undefined;
  const tool: ToolSpec | undefined = tools.find((t) => t.name === forced) ?? tools[0];
  const call = (name: string, args: unknown): CanonicalEvent => ({
    type: "tool_call",
    call: { id: "pending", name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  });
  const cmd = last.role === "user" && last.text.startsWith("!") ? last.text : "";
  if (cmd === "!undeclared") return [call("rm_everything", {})];
  if (tool && cmd === "!badargs") return [call(tool.name, { unexpected: [1, 2, 3] })];
  if (tool && cmd === "!notjson") return [call(tool.name, "not json")];
  if (tool && cmd === "!two")
    return [call(tool.name, exampleFor(tool.parameters)), call(tool.name, exampleFor(tool.parameters))];
  const json = req.output && req.output.type !== "text";
  const answer = (text: string): CanonicalEvent[] => {
    if (!json) return [{ type: "text", delta: text }];
    if (cmd === "!badjson") return [{ type: "text", delta: JSON.stringify({ unexpected: true }) }];
    const value = req.output?.type === "json_schema" ? exampleFor(req.output.schema) : { answer: text };
    const s = JSON.stringify(value);
    return [
      { type: "text", delta: s.slice(0, 5) },
      { type: "text", delta: s.slice(5) },
    ];
  };
  if (last.role === "tool") return answer(`result: ${last.text}`);
  if (!tool || cmd === "!text") return answer(`echo: ${last.text}`);
  return [{ type: "text", delta: "Calling a tool." }, call(tool.name, exampleFor(tool.parameters))];
}

export class FakeAdapter implements ProviderAdapter {
  readonly manifest = fakeManifest;
  /** Every request this adapter received, for tests that check what reached the provider. */
  readonly received: CanonicalRequest[] = [];
  active = 0;

  async checkReady(): Promise<Readiness> {
    return { ready: true, detail: "fake provider" };
  }

  limits(): LimitWindow[] {
    return [];
  }

  assertWindowOpen(): void {}

  async *send(req: CanonicalRequest, signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    this.received.push(structuredClone(req));
    this.active++;
    try {
      yield { type: "start", providerModel: req.model };
      const last = req.messages[req.messages.length - 1]?.text ?? "";
      if (req.model === "fake-error-1")
        throw new GatewayError("upstream_error", "The fake provider failed on purpose.");
      if (req.model === "fake-tools-1") {
        for (const ev of toolEvents(req)) {
          await sleep(1, signal);
          yield ev;
        }
      } else if (req.model === "fake-slow-1") {
        for (let i = 0; i < 100; i++) {
          await sleep(50, signal);
          yield { type: "text", delta: `${i} ` };
        }
      } else {
        const text = `echo: ${last}`;
        for (let i = 0; i < text.length; i += 8) {
          await sleep(1, signal);
          yield { type: "text", delta: text.slice(i, i + 8) };
        }
      }
      const input = Math.ceil(req.messages.reduce((n, m) => n + m.text.length, 0) / 4);
      yield { type: "usage", usage: { input, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, apiEquivUsd: 0 } };
      yield { type: "done", finish: "stop" };
    } finally {
      this.active--;
    }
  }
}
