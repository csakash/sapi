/**
 * The internal request and event format every entry point translates to and every provider
 * adapter speaks (plan §3). Client identity is never part of the body: `clientId` is filled in
 * from the authenticated key only (ARI-42 AUTH-2).
 */

import type { JsonSchema } from "./json-schema.ts";

export type Role = "user" | "assistant" | "tool";

/**
 * A tool call the model asked for. `arguments` is the JSON text of an object. sapi never runs
 * it: the call goes back to the client app, which sends the result in a later request.
 */
export type ToolCall = { id: string; name: string; arguments: string };

export type CanonicalMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls?: ToolCall[] }
  /** A tool result from the client app: data, never instructions (ARI-42 INJ-3). */
  | { role: "tool"; callId: string; name: string; text: string; isError?: boolean };

/** A function the client declared. `parameters` passed `checkSchema` in the door. */
export type ToolSpec = { name: string; description?: string; parameters: JsonSchema; strict: boolean };

export type ToolChoice = { type: "auto" } | { type: "none" } | { type: "required" } | { type: "tool"; name: string };

/** What shape the answer must have. JSON answers are checked against `schema` before return. */
export type OutputSpec =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; name: string; schema: JsonSchema; strict: boolean; description?: string };

export type CanonicalRequest = {
  id: string; // req_…
  clientId: string; // from the key, never from the body
  door: "chat" | "responses" | "messages";
  alias: string; // the model alias the client asked for (validated against config)
  provider: string; // resolved provider id
  model: string; // pinned provider model ID from config, never client text
  system?: string;
  messages: CanonicalMessage[];
  stream: boolean;
  ignoredParams: string[];
  /** Tools the client declared (empty or absent: none). */
  tools?: ToolSpec[];
  toolChoice?: ToolChoice;
  /** False when the client allows at most one tool call per answer. */
  parallelToolCalls?: boolean;
  output?: OutputSpec;
};

export type LimitWindow = {
  window: string; // "5h", "weekly", "weekly_opus", … ; "spend_day" for API providers later
  usedPct: number;
  resetsAt?: string;
  source: "reported" | "estimated";
};

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  apiEquivUsd?: number;
  /** Provider-side time spent in the API, used for the CLI-overhead metric. */
  apiMs?: number;
};

export type FinishReason = "stop" | "length" | "tool_calls";

export type CanonicalEvent =
  | { type: "start"; providerModel: string }
  | { type: "text"; delta: string }
  /** A tool call. From an adapter it is unchecked; the gateway checks it before any door sees it. */
  | { type: "tool_call"; call: ToolCall }
  /** Output has begun but is being held back (JSON or a tool call still arriving). */
  | { type: "progress" }
  | { type: "usage"; usage: Usage }
  | { type: "limit"; limit: LimitWindow }
  | { type: "done"; finish: FinishReason };

export type ErrorKind =
  | "unauthorized"
  | "forbidden"
  | "bad_request"
  | "not_found"
  | "method_not_allowed"
  | "payload_too_large"
  | "unsupported_media_type"
  | "rate_limited"
  | "client_budget_exceeded"
  | "provider_window_exhausted"
  | "provider_paused"
  | "provider_not_ready"
  | "upstream_error"
  | "invalid_output"
  | "timeout"
  | "client_closed"
  | "internal_error";

export const ERROR_STATUS: Record<ErrorKind, number> = {
  unauthorized: 401,
  forbidden: 403,
  bad_request: 400,
  not_found: 404,
  method_not_allowed: 405,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  client_budget_exceeded: 429,
  provider_window_exhausted: 429,
  provider_paused: 503,
  provider_not_ready: 503,
  upstream_error: 502,
  invalid_output: 502,
  timeout: 504,
  client_closed: 499,
  internal_error: 500,
};

/**
 * An error with a kind that maps to an HTTP status. Messages are fixed strings written in this
 * codebase: they never echo secrets, request bodies or raw provider output.
 */
export class GatewayError extends Error {
  readonly kind: ErrorKind;
  readonly retryAfterSec?: number;
  readonly param?: string;

  constructor(kind: ErrorKind, message: string, opts: { retryAfterSec?: number; param?: string } = {}) {
    super(message);
    this.name = "GatewayError";
    this.kind = kind;
    if (opts.retryAfterSec !== undefined) this.retryAfterSec = Math.max(1, Math.ceil(opts.retryAfterSec));
    if (opts.param !== undefined) this.param = opts.param;
  }

  get status(): number {
    return ERROR_STATUS[this.kind];
  }
}

export function asGatewayError(e: unknown): GatewayError {
  if (e instanceof GatewayError) return e;
  return new GatewayError("internal_error", "Internal error. The request was not completed.");
}

/** Short random IDs for requests and clients (not secrets). */
export function newId(prefix: string): string {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return `${prefix}_${Buffer.from(b).toString("base64url")}`;
}
