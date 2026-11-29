/**
 * Alerts on abnormal use (ARI-42 LOG-2).
 *
 * The rules run over the hash-chained event and request logs, so there is no separate alert store
 * that could drift or be edited; dismissing an alert is itself an event. Each rule has a test in
 * `test/unit/alerts.test.ts` that makes it fire. Alert text is fixed wording plus metadata (client
 * names, provider names, counts, a refused host); never request content.
 */
import { type Db, recordEvent } from "./db.ts";
import type { ChainResult } from "./hashchain.ts";

export type AlertSeverity = "warning" | "serious" | "critical";

export type Alert = {
  id: string;
  rule: string;
  severity: AlertSeverity;
  title: string;
  text: string;
  at: number;
  count: number;
};

export const LOOKBACK_MS = 7 * 86_400_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const SPIKE_BUCKET_MS = 10 * 60_000;
export const SPIKE_MIN_REQUESTS = 30;
export const SPIKE_FACTOR = 3;
export const BAD_KEY_THRESHOLD = 5;
export const RATE_LIMIT_THRESHOLD = 10;

const PROVIDER_NAMES: Record<string, string> = { "claude-sub": "Claude", "chatgpt-sub": "ChatGPT", fake: "Fake" };
export const providerName = (id: string) => PROVIDER_NAMES[id] ?? "A provider";

/** Hosts from the egress proxy are already parsed; keep only host-name characters, bounded. */
function safeHost(h: unknown): string {
  const s = typeof h === "string" ? h : "";
  const clean = s.replace(/[^A-Za-z0-9.:[\]-]/g, "?").slice(0, 253);
  return clean || "(unknown host)";
}

type EventRow = { seq: number; at: number; kind: string; detail_json: string };

function detail(e: EventRow): Record<string, unknown> {
  try {
    const d = JSON.parse(e.detail_json);
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
}

const floorTo = (t: number, size: number) => Math.floor(t / size) * size;

type Group = { at: number; count: number; extra: Record<string, unknown> };

function groupBy<T>(items: T[], key: (x: T) => string, at: (x: T) => number, n: (x: T) => number = () => 1) {
  const out = new Map<string, Group & { first: T }>();
  for (const x of items) {
    const k = key(x);
    const g = out.get(k);
    if (g) {
      g.count += n(x);
      g.at = Math.max(g.at, at(x));
    } else out.set(k, { at: at(x), count: n(x), extra: {}, first: x });
  }
  return out;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export type AlertInputs = {
  /** The latest hash-chain verification, when the caller has one. */
  chain?: { requests: ChainResult; events: ChainResult } | null;
};

/** Every alert in the lookback window that hasn't been dismissed, newest first. */
export function computeAlerts(db: Db, now = Date.now(), inputs: AlertInputs = {}): Alert[] {
  const since = now - LOOKBACK_MS;
  const events = db
    .query("SELECT seq, at, kind, detail_json FROM events WHERE at >= ? ORDER BY seq")
    .all(since) as EventRow[];
  const byKind = (k: string) => events.filter((e) => e.kind === k);
  const names = new Map(
    (db.query("SELECT id, name FROM clients").all() as Array<{ id: string; name: string }>).map((c) => [c.id, c.name]),
  );
  const clientName = (id: unknown) => (typeof id === "string" && names.get(id)) || "A deleted client";
  const out: Alert[] = [];

  // Blocked egress: a provider process tried to reach a host that isn't on its allowlist.
  for (const [, g] of groupBy(
    byKind("egress_blocked"),
    (e) => {
      const d = detail(e);
      return `${d.provider}|${safeHost(d.host)}|${d.port}|${floorTo(e.at, DAY)}`;
    },
    (e) => e.at,
  )) {
    const d = detail(g.first);
    const host = safeHost(d.host);
    const port = Number.isInteger(d.port) ? Number(d.port) : 0;
    const who =
      d.provider === "chatgpt-sub" ? "sapi's ChatGPT client" : `The ${providerName(String(d.provider))} process`;
    out.push({
      id: `egress:${String(d.provider).slice(0, 20)}:${host}:${port}:${floorTo(g.first.at, DAY)}`,
      rule: "egress_blocked",
      severity: "serious",
      title: "Blocked egress",
      text: `${who} tried to reach ${host}${port ? `:${port}` : ""}, which isn't on its allowlist. The connection was refused.`,
      at: g.at,
      count: g.count,
    });
  }

  // Kill switches.
  for (const e of byKind("kill_switch_on")) {
    const d = detail(e);
    const from = d.actor === "dashboard" ? "the dashboard" : "the command line";
    const what =
      d.scope === "global"
        ? "Everything was"
        : d.scope === "provider"
          ? `${providerName(String(d.target))} was`
          : `Client ${clientName(d.target)} was`;
    out.push({
      id: `kill:${e.seq}`,
      rule: "kill_switch",
      severity: "warning",
      title: "Kill switch used",
      text: `${what} paused from ${from}. Running requests were stopped and new ones get 503 provider_paused.`,
      at: e.at,
      count: 1,
    });
  }

  // Refused requests from the request log: budgets, rate limits, provider usage limits.
  const refused = db
    .query(
      "SELECT client_id, provider, error_kind, received_at FROM requests WHERE received_at >= ? AND error_kind IN ('client_budget_exceeded', 'rate_limited', 'provider_window_exhausted', 'invalid_output')",
    )
    .all(since) as Array<{ client_id: string; provider: string | null; error_kind: string; received_at: number }>;
  for (const [, g] of groupBy(
    refused.filter((r) => r.error_kind === "client_budget_exceeded"),
    (r) => `${r.client_id}|${floorTo(r.received_at, HOUR)}`,
    (r) => r.received_at,
  )) {
    out.push({
      id: `budget:${g.first.client_id}:${floorTo(g.first.received_at, HOUR)}`,
      rule: "budget_halt",
      severity: "warning",
      title: "Budget halt",
      text: `${clientName(g.first.client_id)} reached its daily budget; ${plural(g.count, "request was", "requests were")} refused with 429.`,
      at: g.at,
      count: g.count,
    });
  }
  for (const [, g] of groupBy(
    refused.filter((r) => r.error_kind === "rate_limited"),
    (r) => `${r.client_id}|${floorTo(r.received_at, HOUR)}`,
    (r) => r.received_at,
  )) {
    if (g.count < RATE_LIMIT_THRESHOLD) continue;
    out.push({
      id: `rate:${g.first.client_id}:${floorTo(g.first.received_at, HOUR)}`,
      rule: "rate_limited",
      severity: "warning",
      title: "Rate limit reached",
      text: `${clientName(g.first.client_id)} was refused ${plural(g.count, "time")} in an hour by its rate limit or concurrency cap.`,
      at: g.at,
      count: g.count,
    });
  }
  // Answers that failed the output check (OUT-1): a tool call or JSON that broke the declared
  // schema. A model that keeps calling tools it wasn't given may be following injected text.
  for (const [, g] of groupBy(
    refused.filter((r) => r.error_kind === "invalid_output"),
    (r) => `${r.client_id}|${r.provider ?? ""}|${floorTo(r.received_at, HOUR)}`,
    (r) => r.received_at,
  )) {
    out.push({
      id: `invalid:${g.first.client_id}:${String(g.first.provider ?? "").slice(0, 20)}:${floorTo(g.first.received_at, HOUR)}`,
      rule: "invalid_output",
      severity: "serious",
      title: "Invalid model output",
      text: `${plural(g.count, "answer")} from ${providerName(g.first.provider ?? "")} to ${clientName(g.first.client_id)} failed sapi's output check (a tool call or JSON that didn't match the declared schema) and ${g.count === 1 ? "was" : "were"} refused with 502. If the model calls tools it wasn't given, it may be following instructions hidden in its input.`,
      at: g.at,
      count: g.count,
    });
  }
  const limitHits = [
    ...refused
      .filter((r) => r.error_kind === "provider_window_exhausted")
      .map((r) => ({ provider: r.provider ?? "", at: r.received_at })),
    ...byKind("chatgpt_usage_limit").map((e) => ({ provider: "chatgpt-sub", at: e.at })),
  ];
  for (const [, g] of groupBy(
    limitHits,
    (r) => `${r.provider}|${floorTo(r.at, HOUR)}`,
    (r) => r.at,
  )) {
    out.push({
      id: `window:${g.first.provider}:${floorTo(g.first.at, HOUR)}`,
      rule: "usage_limit",
      severity: "warning",
      title: "Usage limit reached",
      text: `${providerName(g.first.provider)}'s usage limit was reached, so calls fail fast until it resets. Clients using model "auto" move to the other provider.`,
      at: g.at,
      count: g.count,
    });
  }

  // Bad keys, refused cross-site requests, failed dashboard sign-ins: counted per hour.
  const hourly = (
    kind: string,
    rule: string,
    severity: AlertSeverity,
    title: string,
    threshold: number,
    text: (n: number) => string,
  ) => {
    for (const [, g] of groupBy(
      byKind(kind),
      (e) => String(floorTo(e.at, HOUR)),
      (e) => e.at,
      (e) => {
        const c = detail(e).count;
        return Number.isInteger(c) && Number(c) > 0 ? Number(c) : 1;
      },
    )) {
      if (g.count < threshold) continue;
      out.push({
        id: `${rule}:${floorTo(g.first.at, HOUR)}`,
        rule,
        severity,
        title,
        text: text(g.count),
        at: g.at,
        count: g.count,
      });
    }
  };
  hourly(
    "auth_failed",
    "bad_keys",
    "warning",
    "Requests with bad keys",
    BAD_KEY_THRESHOLD,
    (n) =>
      `${plural(n, "request")} in an hour had a missing or invalid key. A misconfigured app, or someone trying keys.`,
  );
  hourly(
    "http_refused",
    "cross_site",
    "warning",
    "Cross-site requests refused",
    1,
    (n) =>
      `${plural(n, "request")} from a web page or with a foreign Host header ${n === 1 ? "was" : "were"} refused by the Host and Origin checks.`,
  );
  hourly(
    "admin_login_failed",
    "dashboard_login",
    "serious",
    "Failed dashboard sign-in",
    1,
    (n) => `${plural(n, "dashboard sign-in")} used a wrong or expired code. Codes come only from sapi dashboard.`,
  );

  for (const e of byKind("child_unsafe_init")) {
    out.push({
      id: `unsafe:${e.seq}`,
      rule: "unsafe_child",
      severity: "critical",
      title: "Unsafe Claude start stopped",
      text: "A Claude process started with tools or MCP servers available, and sapi stopped it before it answered. Check sapi's Claude profile with sapi doctor.",
      at: e.at,
      count: 1,
    });
  }

  out.push(...spikes(db, now, clientName), ...fingerprints(db, since, clientName));

  for (const table of ["requests", "events"] as const) {
    const r = inputs.chain?.[table];
    if (r && !r.ok) {
      out.push({
        id: `chain:${table}:${r.brokenAtSeq}`,
        rule: "chain_broken",
        severity: "critical",
        title: "Log tampering detected",
        text: `The ${table} log's hash chain is broken at row ${r.brokenAtSeq} (${r.reason}). A row was edited, removed or reordered outside sapi.`,
        at: now,
        count: 1,
      });
    }
  }

  const dismissed = dismissals(events);
  return out
    .filter((a) => !(a.at <= (dismissed.ids.get(a.id) ?? -1) || a.at <= dismissed.allBefore))
    .sort((a, b) => b.at - a.at)
    .slice(0, 100);
}

/** A client sending at least 30 requests in 10 minutes, and three times its usual rate. */
function spikes(db: Db, now: number, clientName: (id: string) => string): Alert[] {
  const start = now - DAY - LOOKBACK_MS;
  const rows = db
    .query(
      "SELECT client_id, CAST(received_at / CAST(? AS INTEGER) AS INTEGER) AS b, COUNT(*) AS n FROM requests WHERE received_at >= ? GROUP BY client_id, b",
    )
    .all(SPIKE_BUCKET_MS, start) as Array<{ client_id: string; b: number; n: number }>;
  const byClient = new Map<string, Map<number, number>>();
  for (const r of rows) {
    const m = byClient.get(r.client_id) ?? new Map<number, number>();
    m.set(r.b, r.n);
    byClient.set(r.client_id, m);
  }
  const out: Alert[] = [];
  const perWeek = LOOKBACK_MS / SPIKE_BUCKET_MS;
  const firstRecent = Math.floor((now - DAY) / SPIKE_BUCKET_MS);
  for (const [client, buckets] of byClient) {
    for (const [b, n] of buckets) {
      if (b < firstRecent || n < SPIKE_MIN_REQUESTS) continue;
      let before = 0;
      for (const [b2, n2] of buckets) if (b2 < b && b2 >= b - perWeek) before += n2;
      const usual = before / perWeek;
      if (usual > 0 && n < SPIKE_FACTOR * usual) continue;
      const t = b * SPIKE_BUCKET_MS;
      out.push({
        id: `spike:${client}:${t}`,
        rule: "request_spike",
        severity: "warning",
        title: "Request spike",
        text:
          usual > 0
            ? `${clientName(client)} sent ${n} requests in 10 minutes, ${Math.round(n / usual)}× its usual rate.`
            : `${clientName(client)} sent ${n} requests in 10 minutes, with no traffic in the week before.`,
        at: Math.min(now, t + SPIKE_BUCKET_MS),
        count: n,
      });
    }
  }
  return out;
}

/** The software behind a request: the SDK language header and the user agent's first product name. */
export function fingerprintOf(lang: string | null, ua: string | null): string | null {
  const product = (ua ?? "")
    .split(/[/\s]/)[0]!
    .toLowerCase()
    .replace(/^async/, "")
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, 32);
  const l = (lang ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, 16);
  if (product && l) return `${product} (${l})`;
  return product || l || null;
}

/** A key used by different software than it usually is: often a leaked key. */
function fingerprints(db: Db, since: number, clientName: (id: string) => string): Alert[] {
  const out: Alert[] = [];
  const clients = db.query("SELECT DISTINCT client_id FROM requests WHERE received_at >= ?").all(since) as Array<{
    client_id: string;
  }>;
  for (const { client_id } of clients) {
    type Row = { seq: number; received_at: number; sdk_lang: string | null; user_agent: string | null };
    // "Usual" is the software behind the key's first fingerprinted request; only the last 7 days
    // are scanned for anything else, so the check stays cheap as the log grows.
    const first = (
      db
        .query(
          "SELECT seq, received_at, sdk_lang, user_agent FROM requests WHERE client_id = ? AND (sdk_lang IS NOT NULL OR user_agent IS NOT NULL) ORDER BY seq LIMIT 20",
        )
        .all(client_id) as Row[]
    ).find((r) => fingerprintOf(r.sdk_lang, r.user_agent) !== null);
    if (!first) continue;
    const usual = fingerprintOf(first.sdk_lang, first.user_agent)!;
    const rows = db
      .query(
        "SELECT seq, received_at, sdk_lang, user_agent FROM requests WHERE client_id = ? AND received_at >= ? AND seq > ? AND (sdk_lang IS NOT NULL OR user_agent IS NOT NULL) ORDER BY seq",
      )
      .all(client_id, since, first.seq) as Row[];
    const seen = new Map<string, { last: number; count: number }>();
    for (const r of rows) {
      const fp = fingerprintOf(r.sdk_lang, r.user_agent);
      if (!fp || fp === usual) continue;
      const s = seen.get(fp) ?? { last: r.received_at, count: 0 };
      s.count++;
      s.last = r.received_at;
      seen.set(fp, s);
    }
    for (const [fp, s] of seen) {
      out.push({
        id: `fingerprint:${client_id}:${fp}`,
        rule: "new_fingerprint",
        severity: "warning",
        title: "New SDK fingerprint",
        text: `The ${clientName(client_id)} key was used by different software (${fp}) than usual (${usual}). If that wasn't you, rotate the key.`,
        at: s.last,
        count: s.count,
      });
    }
  }
  return out;
}

function dismissals(events: EventRow[]): { ids: Map<string, number>; allBefore: number } {
  const ids = new Map<string, number>();
  let allBefore = -1;
  for (const e of events) {
    if (e.kind === "alerts_dismissed_all") allBefore = Math.max(allBefore, e.at);
    if (e.kind === "alert_dismissed") {
      const list = detail(e).ids;
      if (Array.isArray(list)) for (const id of list) if (typeof id === "string") ids.set(id, e.at);
    }
  }
  return { ids, allBefore };
}

const ALERT_ID_RE = /^[A-Za-z0-9_:.()[\] -]{1,200}$/;

export function dismissAlerts(db: Db, ids: string[] | "all", actor: "cli" | "dashboard"): void {
  if (ids === "all") {
    recordEvent(db, "alerts_dismissed_all", { actor });
    return;
  }
  const clean = ids.filter((id) => ALERT_ID_RE.test(id)).slice(0, 100);
  if (clean.length) recordEvent(db, "alert_dismissed", { ids: clean, actor });
}
