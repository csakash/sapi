/**
 * What each gateway error kind means, written here as fixed text. The dashboard never shows the
 * provider's own error text; a kind it doesn't know is shown as just the kind.
 */
import type { ErrorKind } from "../../canonical.ts";
import type { Severity } from "../types.ts";

export type ErrorInfo = {
  severity: Exclude<Severity, "good">;
  label: string;
  message: string;
  fix: string;
};

const W = { severity: "warning", label: "Warning" } as const;
const S = { severity: "serious", label: "Serious" } as const;
const C = { severity: "critical", label: "Critical" } as const;

export const ERROR_INFO: Record<ErrorKind, ErrorInfo> = {
  unauthorized: {
    ...W,
    message: "No valid client key: it was missing, disabled, expired or rotated.",
    fix: "Check the key the app sends. If it was lost, rotate it on the Clients tab.",
  },
  forbidden: {
    ...S,
    message: "Refused: the key can't use this model or provider, or the Host or Origin check failed.",
    fix: "Widen the client's scope, or call sapi from the app itself rather than from a web page.",
  },
  bad_request: {
    ...W,
    message: "The request didn't match the API format.",
    fix: "Check the SDK version and the parameters the app sends.",
  },
  not_found: {
    ...W,
    message: "No such endpoint or model alias.",
    fix: "Use a model alias from the config. GET /v1/models lists them.",
  },
  method_not_allowed: {
    ...W,
    message: "The endpoint doesn't take that HTTP method.",
    fix: "Use POST for completions, responses and messages, and GET for models.",
  },
  payload_too_large: {
    ...W,
    message: "The request body was over sapi's size limit.",
    fix: "Send less text in one request.",
  },
  unsupported_media_type: {
    ...W,
    message: "The body wasn't sent as JSON.",
    fix: "Send content-type: application/json.",
  },
  rate_limited: {
    ...W,
    message: "The client sent more requests than its rate or concurrency budget allows.",
    fix: "Slow the client down, or raise its budget on the Clients tab.",
  },
  client_budget_exceeded: {
    ...W,
    message: "The client went over its daily request or token budget.",
    fix: "Raise the budget on the Clients tab, or wait for it to reset at midnight.",
  },
  provider_window_exhausted: {
    ...C,
    message: "The subscription's usage window is full, so calls fail fast until it resets.",
    fix: "Wait for the reset shown on the Overview, or point this client at the other provider.",
  },
  provider_paused: {
    ...W,
    message: "The provider was paused with the kill switch, so the request was refused.",
    fix: "Resume it on the Providers & security tab, or run `sapi resume`.",
  },
  provider_not_ready: {
    ...S,
    message: "The provider isn't ready: it isn't signed in, or its readiness check failed.",
    fix: "Run `sapi doctor`, then Re-check on the Providers & security tab.",
  },
  upstream_error: {
    ...S,
    message: "The provider failed, or sent back something sapi couldn't use.",
    fix: "Run `sapi doctor`. Retry if it was a one-off.",
  },
  invalid_output: {
    ...S,
    message: "The model's tool call or JSON answer didn't match the schema the app declared, so sapi refused it.",
    fix: "Retry. If it keeps happening, simplify the schema or check what the conversation feeds the model.",
  },
  timeout: {
    ...S,
    message: "No reply within the time limit.",
    fix: "Retry, or raise the timeout in the config.",
  },
  client_closed: {
    ...W,
    message: "The app hung up before the reply finished.",
    fix: "Usually harmless. If it happens often, check the app's own timeout.",
  },
  internal_error: {
    ...C,
    message: "Something went wrong inside sapi. The request was not completed.",
    fix: "Run `sapi doctor` and check sapi's log.",
  },
};

/** Fixed help text for a kind, or null for a kind this build doesn't know. */
export function errorInfo(kind: unknown): ErrorInfo | null {
  if (typeof kind !== "string" || !Object.hasOwn(ERROR_INFO, kind)) return null;
  return ERROR_INFO[kind as ErrorKind];
}

/** Kinds that are refused before anything runs: the timeline shows one "rejected" segment. */
export const FAST_REJECT: ReadonlySet<string> = new Set([
  "unauthorized",
  "forbidden",
  "bad_request",
  "not_found",
  "method_not_allowed",
  "payload_too_large",
  "unsupported_media_type",
  "rate_limited",
  "client_budget_exceeded",
  "provider_window_exhausted",
  "provider_paused",
  "provider_not_ready",
]);
