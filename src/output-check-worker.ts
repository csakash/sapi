/**
 * The output-check worker: validates model output against client schemas off the gateway's
 * thread (see `src/json-schema.ts`). It gets schemas and values as plain data, runs no code from
 * them, and answers with the problems it found. `src/output-check.ts` stops it if it overruns.
 */
import { type JsonSchema, type Problem, validate } from "./json-schema.ts";

type Job = { id: number; checks: Array<{ schema: JsonSchema; value: unknown }> };

declare const self: { onmessage: ((e: MessageEvent<Job>) => void) | null; postMessage(m: unknown): void };

self.onmessage = (e) => {
  const { id, checks } = e.data;
  let results: Array<Problem | null>;
  try {
    results = checks.map((c) => validate(c.schema, c.value));
  } catch {
    results = checks.map(() => ({ path: "$", message: "couldn't be checked" }));
  }
  self.postMessage({ id, results });
};
