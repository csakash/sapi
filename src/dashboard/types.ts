/**
 * The dashboard API contract (plan §8, §14), shared by the server (`src/dashboard/api.ts`) and the
 * browser code (`src/dashboard/ui/`), which imports these as types only.
 *
 * Everything here is metadata: no prompt or reply text, no full keys (except the one-time key in a
 * create or rotate response), no key hashes, no provider tokens. Strings that come from requests
 * (user agents, SDK headers, egress hosts) are data; the UI renders them as text only.
 *
 * Every /api call except `POST /api/session` needs the session cookie AND the `x-sapi-csrf` header
 * from the sign-in response. Writes are JSON bodies (`content-type: application/json`).
 */

export type Range = "1h" | "24h" | "7d" | "30d";
export const RANGES: readonly Range[] = ["1h", "24h", "7d", "30d"];

export type Severity = "good" | "warning" | "serious" | "critical";

/** Errors from /api: `{ error: { kind, message } }` with the matching HTTP status. */
export type ApiError = { error: { kind: string; message: string } };

/** POST /api/session { code } → this, plus the HttpOnly session cookie. DELETE /api/session signs out. */
export type SessionResponse = { csrf: string; expiresAt: number };

export type ServerInfo = {
  version: string;
  /** e.g. "http://127.0.0.1:8787" */
  url: string;
  startedAt: number;
  now: number;
  /** Model aliases from config, for connect snippets. */
  models: string[];
};

export type Budget = { rpm?: number; requestsPerDay?: number; tokensPerDay?: number; maxConcurrency?: number };
export type Scope = { providers?: string[]; models?: string[] };

export type SwitchState = { global: boolean; providers: string[]; clients: string[] };

/** One usage window, e.g. Claude's 5-hour or weekly window. */
export type LimitWindowView = {
  window: string;
  label: string;
  usedPct: number;
  resetsAt: number | null;
  source: "reported" | "estimated";
  /** When this reading was taken. */
  at: number;
  /** The window has reset since this reading and no new one has arrived. */
  stale: boolean;
};

export type Projection =
  | { status: "unknown"; text: string }
  | {
      status: "good" | "warning";
      text: string;
      /** Percentage points per minute over the last 30 minutes. */
      slopePctPerMin: number;
      /** When the window reaches 100% at this pace, if before it resets. */
      t100: number | null;
      /** Where the window lands when it resets, if it doesn't reach 100% first. */
      atResetPct: number | null;
    };

export type LimitCard = {
  provider: string;
  name: string;
  ready: boolean;
  health: string;
  paused: boolean;
  windows: LimitWindowView[];
  /** For the 5-hour window. */
  projection: Projection;
  /** 5-hour window readings in the current window, oldest first (v is a percentage). */
  samples: Array<{ t: number; v: number }>;
  windowStart: number | null;
  windowEnd: number | null;
  /** sapi's own traffic in this window, by client (the window also counts use outside sapi). */
  share: Array<{ clientId: string; requests: number; tokens: number; frac: number }>;
  note: string | null;
};

export type Kpis = {
  requests: number;
  errors: number;
  successRate: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** cache read / (input + cache read + cache write) */
  cacheShare: number | null;
  apiEquivUsd: number;
  ttftP50Ms: number | null;
  ttftP50ByProvider: Record<string, number | null>;
  overheadAvgMs: number | null;
  prev: {
    requests: number;
    errors: number;
    successRate: number | null;
    tokens: number;
    apiEquivUsd: number;
    ttftP50Ms: number | null;
  };
};

export type Series = {
  range: Range;
  /** Bucket size in ms. */
  size: number;
  /** Oldest first; the last bucket is the current, partial one. */
  buckets: Array<{ t: number; byClient: Record<string, number> }>;
};

export type ErrorCount = { kind: string; http: number; count: number };

export type SdkSeen = { lang: string | null; version: string | null; userAgent: string | null };

export type ClientRow = {
  id: string;
  name: string;
  /** e.g. "sk-sapi-AbCd1234"; the rest of the key is never stored. */
  keyPrefix: string;
  /** 1–8: a stable colour slot by creation order; 0 for the ninth client on (drawn grey). */
  color: number;
  disabled: boolean;
  expiresAt: number | null;
  createdAt: number;
  keyIssuedAt: number;
  lastSeenAt: number | null;
  budget: Budget;
  scope: Scope;
  sdk: SdkSeen | null;
  /** In the selected range. */
  requests: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  ttftP50Ms: number | null;
  today: { requests: number; tokens: number };
  /** This client's share of sapi's Claude tokens in the current 5-hour window (0–1). */
  claudeWindowShare: number | null;
};

export type RequestRow = {
  seq: number;
  id: string;
  at: number;
  clientId: string;
  door: "chat" | "responses" | "messages" | "models";
  provider: string | null;
  modelAlias: string | null;
  modelId: string | null;
  stream: boolean | null;
  status: "ok" | "error" | "rejected" | "aborted";
  httpStatus: number;
  errorKind: string | null;
  queueMs: number | null;
  ttftMs: number | null;
  totalMs: number | null;
  overheadMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  apiEquivUsd: number | null;
  ignoredParams: string[];
  sdkLang: string | null;
  sdkVersion: string | null;
  userAgent: string | null;
};

/** GET /api/overview?range=&client=all|<id>&provider=all|<id>&tz=<getTimezoneOffset()> */
export type OverviewResponse = {
  server: ServerInfo;
  switches: SwitchState;
  alertCount: number;
  /** Account-wide: not affected by the client and provider filters. */
  limits: LimitCard[];
  kpis: Kpis;
  series: Series;
  errors: ErrorCount[];
  clients: ClientRow[];
  /** The newest 8 requests matching the filters. */
  recent: RequestRow[];
};

/** GET /api/requests?range=&client=&provider=&status=all|ok|error&q=&before=<seq>&limit=1..200 */
export type RequestsResponse = { rows: RequestRow[]; total: number; next: number | null };

/** GET /api/requests/<id> */
export type RequestResponse = { row: RequestRow };

/** GET /api/clients?range= */
export type ClientsResponse = { server: ServerInfo; clients: ClientRow[] };

/**
 * POST /api/clients { name, budget?, scope?, expiresInDays? }
 * POST /api/clients/<name>/rotate {}
 * → the key, shown once. sapi keeps only its hash.
 */
export type KeyResponse = { client: ClientRow; key: string };

/**
 * POST /api/clients/<name>/disable {} · POST /api/clients/<name>/enable {}
 * PUT  /api/clients/<name>/budget { budget }
 */
export type ClientResponse = { client: ClientRow };

export type ProviderInfo = {
  id: string;
  name: string;
  kind: string;
  /** Configured in [models]; providers nobody routes to are listed as not in use. */
  inUse: boolean;
  ready: boolean;
  health: string;
  /** Fixed label/value rows, e.g. ["Isolation", "sandbox-exec · scrubbed env · …"]. */
  details: Array<[string, string]>;
  models: Array<{ alias: string; model: string }>;
  inFlight: number;
  paused: boolean;
  egressHosts: string[];
};

export type EgressRow = {
  host: string;
  provider: string;
  allowed: boolean;
  /** Since sapi started today. */
  allowedToday: number;
  blockedToday: number;
  lastBlockedAt: number | null;
};

export type PostureCheck = { status: Severity; label: string; detail: string };

/** GET /api/providers */
export type ProvidersResponse = {
  server: ServerInfo;
  switches: SwitchState;
  providers: ProviderInfo[];
  egress: EgressRow[];
  posture: PostureCheck[];
};

/** POST /api/providers/<id>/recheck {} → the provider, with a fresh readiness check. */
export type RecheckResponse = { provider: ProviderInfo };

/**
 * POST /api/switches { scope: "global" | "provider" | "client", target, paused }
 * (`target` is "*" for global, a provider id, or a client name). Pausing stops matching in-flight
 * requests at once.
 */
export type SwitchesResponse = { switches: SwitchState };

export type Alert = {
  /** Stable, so a dismissal sticks. */
  id: string;
  rule: string;
  severity: Exclude<Severity, "good">;
  title: string;
  text: string;
  /** The latest occurrence. */
  at: number;
  count: number;
};

/** GET /api/alerts · POST /api/alerts/dismiss { ids: string[] } or { all: true } */
export type AlertsResponse = { alerts: Alert[] };

/**
 * GET /api/live: a text/event-stream (read it with fetch, so the CSRF header can be sent).
 *   event: request   data: RequestRow
 *   event: switches  data: SwitchState
 *   event: alerts    data: { count: number }
 * plus `: ping` comments every 15 s.
 */
export type LiveEvent =
  | { event: "request"; data: RequestRow }
  | { event: "switches"; data: SwitchState }
  | { event: "alerts"; data: { count: number } };
