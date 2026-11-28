/**
 * Dashboard numbers from the request log (plan §13 metrics). Read-only, parameterised SQL over
 * metadata rows; nothing here sees prompt or reply text, because none is stored.
 */
import { type Client, keyIssuedAt, listClients } from "../auth.ts";
import { usageToday } from "../budgets.ts";
import type { Db } from "../db.ts";
import type { ClientRow, ErrorCount, Kpis, Range, RequestRow, Series } from "./types.ts";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export const RANGE_SPEC: Record<Range, { n: number; size: number }> = {
  "1h": { n: 12, size: 5 * MIN },
  "24h": { n: 24, size: HOUR },
  "7d": { n: 28, size: 6 * HOUR },
  "30d": { n: 30, size: DAY },
};

export type Filters = {
  range: Range;
  clientId: string | null;
  provider: string | null;
  /** The browser's `getTimezoneOffset()`, so buckets line up with local hours and days. */
  tzOffsetMin: number;
};

export type Bounds = { start: number; end: number; size: number; n: number; shift: number };

export function bounds(f: Pick<Filters, "range" | "tzOffsetMin">, now = Date.now()): Bounds {
  const { n, size } = RANGE_SPEC[f.range];
  // `| 0`: never -0, which SQLite would bind as a float and turn the bucket maths fractional.
  const shift = (-f.tzOffsetMin * MIN) | 0;
  const current = Math.floor((now + shift) / size) * size - shift;
  return { start: current - (n - 1) * size, end: now, size, n, shift };
}

/**
 * Every query is a fixed string with named parameters: the filters are bound values, never SQL
 * text ("$client IS NULL OR …" switches a filter off). Nothing from a request is concatenated.
 */
type P = { from: number; to: number; client: string | null; provider: string | null };

const FILTER =
  "received_at >= $from AND received_at < $to AND ($client IS NULL OR client_id = $client) AND ($provider IS NULL OR provider = $provider)";

const SQL = {
  ttftCount: `SELECT COUNT(*) AS n FROM requests WHERE ${FILTER} AND ttft_ms IS NOT NULL`,
  ttftAt: `SELECT ttft_ms AS v FROM requests WHERE ${FILTER} AND ttft_ms IS NOT NULL ORDER BY ttft_ms LIMIT 1 OFFSET $offset`,
  totals: `SELECT COUNT(*) AS n,
       COALESCE(SUM(CASE WHEN http_status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
       COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(output_tokens), 0) AS out,
       COALESCE(SUM(cache_read_tokens), 0) AS cr, COALESCE(SUM(cache_write_tokens), 0) AS cw,
       COALESCE(SUM(api_equiv_usd), 0) AS usd
     FROM requests WHERE ${FILTER}`,
  overhead: `SELECT AVG(overhead_ms) AS v FROM requests WHERE ${FILTER} AND provider = 'claude-sub' AND overhead_ms IS NOT NULL`,
  series: `SELECT CAST((received_at + $shift) / $size AS INTEGER) AS k, client_id AS c, COUNT(*) AS n
     FROM requests WHERE ${FILTER} GROUP BY k, c`,
  errors: `SELECT COALESCE(error_kind, 'unknown') AS kind, http_status AS http, COUNT(*) AS count
     FROM requests WHERE ${FILTER} AND http_status >= 400 GROUP BY kind, http ORDER BY count DESC`,
  perClient: `SELECT client_id AS c, COUNT(*) AS n, COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(output_tokens), 0) AS out,
       COALESCE(SUM(CASE WHEN http_status >= 400 THEN 1 ELSE 0 END), 0) AS errors
     FROM requests WHERE ${FILTER} GROUP BY client_id`,
} as const;

const params = (f: Pick<Filters, "clientId" | "provider">, from: number, to: number): P => ({
  from,
  to,
  client: f.clientId,
  provider: f.provider,
});

function median(db: Db, p: P): number | null {
  const n = (db.query(SQL.ttftCount).get(p) as { n: number }).n;
  if (n === 0) return null;
  const r = db.query(SQL.ttftAt).get({ ...p, offset: Math.floor(n / 2) }) as { v: number } | null;
  return r?.v ?? null;
}

type Totals = { n: number; errors: number; inp: number; out: number; cr: number; cw: number; usd: number };

const totals = (db: Db, p: P) => db.query(SQL.totals).get(p) as Totals;

export function kpis(db: Db, f: Filters, now = Date.now(), providers: string[] = ["claude-sub", "chatgpt-sub"]): Kpis {
  const b = bounds(f, now);
  const span = b.end - b.start;
  const cur = params(f, b.start, b.end + 1);
  const prev = params(f, b.start - span, b.start);
  const t = totals(db, cur);
  const p = totals(db, prev);
  const byProvider: Record<string, number | null> = {};
  for (const id of providers) {
    if (f.provider && f.provider !== id) continue;
    byProvider[id] = median(db, { ...cur, provider: id });
  }
  const overhead = db.query(SQL.overhead).get(cur) as { v: number | null };
  const inputAll = t.inp + t.cr + t.cw;
  return {
    requests: t.n,
    errors: t.errors,
    successRate: t.n ? 1 - t.errors / t.n : null,
    inputTokens: t.inp,
    outputTokens: t.out,
    cacheReadTokens: t.cr,
    cacheShare: inputAll ? t.cr / inputAll : null,
    apiEquivUsd: t.usd,
    ttftP50Ms: median(db, cur),
    ttftP50ByProvider: byProvider,
    overheadAvgMs: overhead.v === null ? null : Math.round(overhead.v),
    prev: {
      requests: p.n,
      errors: p.errors,
      successRate: p.n ? 1 - p.errors / p.n : null,
      tokens: p.inp + p.out,
      apiEquivUsd: p.usd,
      ttftP50Ms: median(db, prev),
    },
  };
}

export function series(db: Db, f: Filters, now = Date.now()): Series {
  const b = bounds(f, now);
  const rows = db.query(SQL.series).all({ ...params(f, b.start, b.end + 1), shift: b.shift, size: b.size }) as Array<{
    k: number;
    c: string;
    n: number;
  }>;
  const buckets = Array.from({ length: b.n }, (_, i) => ({
    t: b.start + i * b.size,
    byClient: {} as Record<string, number>,
  }));
  for (const r of rows) {
    const t = r.k * b.size - b.shift;
    const i = Math.round((t - b.start) / b.size);
    const bucket = buckets[i];
    if (bucket) bucket.byClient[r.c] = (bucket.byClient[r.c] ?? 0) + r.n;
  }
  return { range: f.range, size: b.size, buckets };
}

export function errorCounts(db: Db, f: Filters, now = Date.now()): ErrorCount[] {
  const b = bounds(f, now);
  return (db.query(SQL.errors).all(params(f, b.start, b.end + 1)) as ErrorCount[]).map((e) => ({
    kind: e.kind,
    http: e.http,
    count: e.count,
  }));
}

type DbRequest = {
  seq: number;
  id: string;
  client_id: string;
  received_at: number;
  door: string;
  provider: string | null;
  model_alias: string | null;
  model_id: string | null;
  stream: number | null;
  status: string;
  http_status: number | null;
  error_kind: string | null;
  queue_ms: number | null;
  ttft_ms: number | null;
  total_ms: number | null;
  overhead_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  api_equiv_usd: number | null;
  ignored_params: string | null;
  sdk_lang: string | null;
  sdk_version: string | null;
  user_agent: string | null;
};

const ROW_COLUMNS =
  "seq, id, client_id, received_at, door, provider, model_alias, model_id, stream, status, http_status, error_kind, queue_ms, ttft_ms, total_ms, overhead_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, api_equiv_usd, ignored_params, sdk_lang, sdk_version, user_agent";

const DOORS = new Set(["chat", "responses", "messages", "models"]);
const STATUSES = new Set(["ok", "error", "rejected", "aborted"]);

export function toRequestRow(r: DbRequest): RequestRow {
  return {
    seq: r.seq,
    id: r.id,
    at: r.received_at,
    clientId: r.client_id,
    door: (DOORS.has(r.door) ? r.door : "chat") as RequestRow["door"],
    provider: r.provider,
    modelAlias: r.model_alias,
    modelId: r.model_id,
    stream: r.stream === null ? null : r.stream === 1,
    status: (STATUSES.has(r.status) ? r.status : "error") as RequestRow["status"],
    httpStatus: r.http_status ?? 0,
    errorKind: r.error_kind,
    queueMs: r.queue_ms,
    ttftMs: r.ttft_ms,
    totalMs: r.total_ms,
    overheadMs: r.overhead_ms,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    apiEquivUsd: r.api_equiv_usd,
    ignoredParams: r.ignored_params ? r.ignored_params.split(",").filter(Boolean) : [],
    sdkLang: r.sdk_lang,
    sdkVersion: r.sdk_version,
    userAgent: r.user_agent,
  };
}

const BY_SEQ = `SELECT ${ROW_COLUMNS} FROM requests WHERE seq = ?`;
const BY_ID = `SELECT ${ROW_COLUMNS} FROM requests WHERE id = ?`;

export function requestBySeq(db: Db, seq: number): RequestRow | null {
  const r = db.query(BY_SEQ).get(seq) as DbRequest | null;
  return r ? toRequestRow(r) : null;
}

export function requestById(db: Db, id: string): RequestRow | null {
  const r = db.query(BY_ID).get(id) as DbRequest | null;
  return r ? toRequestRow(r) : null;
}

export type RequestQuery = Filters & {
  status: "all" | "ok" | "error";
  q: string;
  before: number | null;
  limit: number;
};

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const LOG_FILTER = `r.received_at >= $from AND r.received_at < $to
  AND ($client IS NULL OR r.client_id = $client) AND ($provider IS NULL OR r.provider = $provider)
  AND ($status = 'all' OR ($status = 'ok' AND r.status = 'ok') OR ($status = 'error' AND r.http_status >= 400))
  AND ($like IS NULL OR LOWER(r.id) LIKE $like ESCAPE '\\' OR LOWER(c.name) LIKE $like ESCAPE '\\'
       OR LOWER(r.model_alias) LIKE $like ESCAPE '\\' OR LOWER(r.model_id) LIKE $like ESCAPE '\\'
       OR LOWER(r.error_kind) LIKE $like ESCAPE '\\' OR LOWER(r.door) LIKE $like ESCAPE '\\'
       OR LOWER(r.provider) LIKE $like ESCAPE '\\')`;
const LOG_COUNT = `SELECT COUNT(*) AS n FROM requests r LEFT JOIN clients c ON c.id = r.client_id WHERE ${LOG_FILTER}`;
const LOG_PAGE = `SELECT ${ROW_COLUMNS.split(", ")
  .map((c) => `r.${c}`)
  .join(", ")} FROM requests r LEFT JOIN clients c ON c.id = r.client_id
  WHERE ${LOG_FILTER} AND ($before IS NULL OR r.seq < $before) ORDER BY r.seq DESC LIMIT $limit`;

export function listRequests(
  db: Db,
  rq: RequestQuery,
  now = Date.now(),
): { rows: RequestRow[]; total: number; next: number | null } {
  const b = bounds(rq, now);
  const q = rq.q.trim().toLowerCase();
  const p = {
    ...params(rq, b.start, b.end + 1),
    status: rq.status,
    like: q ? `%${escapeLike(q)}%` : null,
  };
  const total = (db.query(LOG_COUNT).get(p) as { n: number }).n;
  const rows = db.query(LOG_PAGE).all({ ...p, before: rq.before, limit: rq.limit }) as DbRequest[];
  const mapped = rows.map(toRequestRow);
  return { rows: mapped, total, next: mapped.length === rq.limit ? mapped[mapped.length - 1]!.seq : null };
}

/** Colour slots 1–8 by creation order (dataviz: a fixed categorical order, never cycled). */
export function colorSlots(clients: Client[]): Map<string, number> {
  return new Map(clients.map((c, i) => [c.id, i < 8 ? i + 1 : 0]));
}

export function clientRows(
  db: Db,
  f: Filters,
  now = Date.now(),
  claudeShare: Map<string, number> = new Map(),
): ClientRow[] {
  const all = listClients(db);
  const colors = colorSlots(all);
  const b = bounds(f, now);
  const stats = new Map(
    (
      db.query(SQL.perClient).all(params({ clientId: null, provider: f.provider }, b.start, b.end + 1)) as Array<{
        c: string;
        n: number;
        inp: number;
        out: number;
        errors: number;
      }>
    ).map((r) => [r.c, r]),
  );
  return all
    .filter((c) => !f.clientId || c.id === f.clientId)
    .map((c) => {
      const s = stats.get(c.id);
      const sdk = db
        .query(
          "SELECT sdk_lang, sdk_version, user_agent FROM requests WHERE client_id = ? AND (sdk_lang IS NOT NULL OR user_agent IS NOT NULL) ORDER BY seq DESC LIMIT 1",
        )
        .get(c.id) as { sdk_lang: string | null; sdk_version: string | null; user_agent: string | null } | null;
      return {
        id: c.id,
        name: c.name,
        keyPrefix: c.keyPrefix,
        color: colors.get(c.id) ?? 0,
        disabled: c.disabled,
        expiresAt: c.expiresAt,
        createdAt: c.createdAt,
        keyIssuedAt: keyIssuedAt(db, c),
        lastSeenAt: c.lastSeenAt,
        budget: c.budget,
        scope: c.scope,
        sdk: sdk ? { lang: sdk.sdk_lang, version: sdk.sdk_version, userAgent: sdk.user_agent } : null,
        requests: s?.n ?? 0,
        inputTokens: s?.inp ?? 0,
        outputTokens: s?.out ?? 0,
        errors: s?.errors ?? 0,
        ttftP50Ms: s ? median(db, params({ clientId: c.id, provider: f.provider }, b.start, b.end + 1)) : null,
        today: usageToday(db, c.id, now),
        claudeWindowShare: claudeShare.get(c.id) ?? null,
      };
    });
}

/** sapi's traffic to one provider since `since`, by client (tokens are input + output). */
export function shareSince(
  db: Db,
  provider: string,
  since: number,
): Array<{ clientId: string; requests: number; tokens: number; frac: number }> {
  const rows = db
    .query(
      "SELECT client_id AS c, COUNT(*) AS n, COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS t FROM requests WHERE provider = ? AND received_at >= ? AND status = 'ok' GROUP BY client_id ORDER BY t DESC",
    )
    .all(provider, since) as Array<{ c: string; n: number; t: number }>;
  const total = rows.reduce((s, r) => s + r.t, 0);
  return rows.map((r) => ({ clientId: r.c, requests: r.n, tokens: r.t, frac: total ? r.t / total : 0 }));
}
