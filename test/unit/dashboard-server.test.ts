/**
 * The dashboard's server side: the limit projection, the request-log statistics and the admin
 * sessions (one-time codes, expiry, the cookie + CSRF pair).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "../../src/auth.ts";
import {
  AdminSessions,
  consumeLoginCode,
  createLoginCode,
  LoginThrottle,
  loginCodePending,
  readSessionCookie,
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
} from "../../src/dashboard/admin.ts";
import { bounds, kpis, listRequests, series } from "../../src/dashboard/stats.ts";
import { type Db, openDb } from "../../src/db.ts";
import { latestReadings, project, type Reading } from "../../src/limits.ts";
import { recordLimit, recordRequest } from "../../src/meter.ts";
import { tempRoot } from "../helpers.ts";

const MIN = 60_000;
let root: string;
let db: Db;
beforeEach(() => {
  root = tempRoot("sapi-dash-");
  db = openDb(join(root, "sapi.db"));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("projection", () => {
  const now = 1_800_000_000_000;
  const reset = now + 120 * MIN;
  const r = (minsAgo: number, usedPct: number, resetsAt: number | null = reset): Reading => ({
    at: now - minsAgo * MIN,
    usedPct,
    resetsAt,
    source: "reported",
  });

  test("needs readings, a reset time and a few minutes of them", () => {
    expect(project([], now).status).toBe("unknown");
    expect(project([r(0, 10, null)], now).status).toBe("unknown");
    expect(project([r(2, 10), r(0, 11)], now).status).toBe("unknown");
  });

  test("warns when the pace reaches 100% before the reset", () => {
    // 1 point a minute from 60%: 100% in 40 minutes, the reset is in 120.
    const p = project([r(30, 30), r(0, 60)], now);
    expect(p.status).toBe("warning");
    if (p.status === "unknown") throw new Error("unexpected");
    expect(p.slopePctPerMin).toBeCloseTo(1, 5);
    expect(p.t100).toBe(now + 40 * MIN);
    expect(p.text).toContain("hit 100% in 40 min, 1h 20m before the window resets");
  });

  test("projects the level at the reset when the pace is slow", () => {
    const p = project([r(30, 20), r(0, 23)], now);
    expect(p.status).toBe("good");
    if (p.status === "unknown") throw new Error("unexpected");
    expect(p.atResetPct).toBeCloseTo(35, 5);
  });

  test("flat use, a used-up window, a reset window and an older window", () => {
    expect(project([r(30, 40), r(0, 40)], now)).toMatchObject({ status: "good", slopePctPerMin: 0 });
    expect(project([r(1, 100)], now)).toMatchObject({ status: "warning" });
    expect(project([r(0, 50, now - MIN)], now).status).toBe("unknown");
    // Readings from the previous window (another reset time) don't count toward the pace.
    expect(project([r(40, 90, now - 10 * MIN), r(3, 1), r(0, 2)], now).status).toBe("unknown");
  });

  test("latest readings come from the stored snapshots", () => {
    recordLimit(
      db,
      "claude-sub",
      { window: "5h", usedPct: 12, source: "reported", resetsAt: new Date(reset).toISOString() },
      now - 5 * MIN,
    );
    recordLimit(
      db,
      "claude-sub",
      { window: "5h", usedPct: 14, source: "reported", resetsAt: new Date(reset).toISOString() },
      now,
    );
    recordLimit(db, "claude-sub", { window: "weekly", usedPct: 3, source: "reported" }, now);
    const m = latestReadings(db, "claude-sub", now);
    expect(m.get("5h")).toMatchObject({ usedPct: 14, resetsAt: reset });
    expect(m.get("weekly")?.usedPct).toBe(3);
  });
});

describe("statistics", () => {
  let seq = 0;
  const add = (clientId: string, at: number, patch: Record<string, unknown> = {}) =>
    recordRequest(db, {
      id: `req_stat${String(seq++).padStart(12, "0")}`,
      clientId,
      receivedAt: at,
      door: "chat",
      provider: "claude-sub",
      modelAlias: "sonnet",
      status: "ok",
      httpStatus: 200,
      inputTokens: 100,
      outputTokens: 10,
      ttftMs: 1000,
      ...patch,
    });

  test("buckets line up with the browser's local hours", () => {
    const now = Date.UTC(2026, 10, 28, 10, 40);
    // IST is UTC+5:30, so getTimezoneOffset() is -330 and local hours start at :30 UTC.
    const b = bounds({ range: "24h", tzOffsetMin: -330 }, now);
    expect(new Date(b.start + 23 * 3_600_000).getUTCMinutes()).toBe(30);
    expect(b.n).toBe(24);
  });

  test("series, totals, errors and the previous period", () => {
    const a = createClient(db, { name: "alpha" }).client.id;
    const z = createClient(db, { name: "zulu" }).client.id;
    const now = Date.now();
    add(a, now - 10 * MIN);
    add(a, now - 5 * MIN, { ttftMs: 3000 });
    add(z, now - 5 * MIN, {
      status: "rejected",
      httpStatus: 429,
      errorKind: "client_budget_exceeded",
      inputTokens: 0,
      outputTokens: 0,
      ttftMs: null,
    });
    add(a, now - 26 * 3_600_000); // the previous 24 hours
    const f = { range: "24h" as const, clientId: null, provider: null, tzOffsetMin: 0 };
    const k = kpis(db, f, now);
    expect(k).toMatchObject({ requests: 3, errors: 1, inputTokens: 200, outputTokens: 20, ttftP50Ms: 3000 });
    expect(k.successRate).toBeCloseTo(2 / 3, 5);
    expect(k.prev.requests).toBe(1);
    const s = series(db, f, now);
    const total = s.buckets.reduce((sum, b) => sum + Object.values(b.byClient).reduce((x, y) => x + y, 0), 0);
    expect(total).toBe(3);
    expect(s.buckets.at(-1)!.byClient[a]).toBeGreaterThanOrEqual(1);
    expect(kpis(db, { ...f, clientId: z }, now).requests).toBe(1);
  });

  test("the request log: search, status filter and pages; LIKE wildcards are literal", () => {
    const a = createClient(db, { name: "searchable" }).client.id;
    const now = Date.now();
    for (let i = 0; i < 5; i++) add(a, now - i * MIN);
    add(a, now, { status: "error", httpStatus: 502, errorKind: "upstream_error" });
    const q = { range: "1h" as const, clientId: null, provider: null, tzOffsetMin: 0 };
    const page1 = listRequests(db, { ...q, status: "all", q: "", before: null, limit: 4 }, now);
    expect(page1.rows).toHaveLength(4);
    expect(page1.total).toBe(6);
    const page2 = listRequests(db, { ...q, status: "all", q: "", before: page1.next, limit: 4 }, now);
    expect(page2.rows).toHaveLength(2);
    expect(page2.next).toBeNull();
    expect(listRequests(db, { ...q, status: "error", q: "", before: null, limit: 50 }, now).total).toBe(1);
    expect(listRequests(db, { ...q, status: "all", q: "searchABLE", before: null, limit: 50 }, now).total).toBe(6);
    expect(listRequests(db, { ...q, status: "all", q: "%", before: null, limit: 50 }, now).total).toBe(0);
    expect(listRequests(db, { ...q, status: "all", q: "upstream", before: null, limit: 50 }, now).total).toBe(1);
  });
});

describe("admin sessions", () => {
  test("a code is single-use, expires, and only its hash is stored", () => {
    const { code } = createLoginCode(db);
    const stored = db.query("SELECT code_hash FROM admin_codes").all() as Array<{ code_hash: string }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.code_hash).not.toContain(code);
    expect(loginCodePending(db, code)).toBe(true);
    expect(consumeLoginCode(db, code)).toBe(true);
    expect(consumeLoginCode(db, code)).toBe(false);
    expect(loginCodePending(db, code)).toBe(false);
    const old = createLoginCode(db, Date.now() - 6 * MIN);
    expect(consumeLoginCode(db, old.code)).toBe(false);
    for (const junk of [null, 42, "", "x".repeat(43), "../../etc/passwd"])
      expect(consumeLoginCode(db, junk)).toBe(false);
  });

  test("a session needs its own cookie and token, and ends when idle or old", () => {
    let t = 1_000_000;
    const s = new AdminSessions(() => t);
    const a = s.create();
    const b = s.create();
    expect(s.check(a.cookie, a.csrf)).toBe(true);
    expect(s.check(a.cookie, b.csrf)).toBe(false);
    expect(s.check(null, a.csrf)).toBe(false);
    expect(s.check(a.cookie, null)).toBe(false);
    t += SESSION_IDLE_MS + 1;
    expect(s.check(a.cookie, a.csrf)).toBe(false);
    const c = s.create();
    for (let i = 0; i < 8; i++) {
      t += SESSION_IDLE_MS - 1;
      s.check(c.cookie, c.csrf);
    }
    expect(t - 1_000_000).toBeGreaterThan(SESSION_MAX_MS);
    expect(s.check(c.cookie, c.csrf)).toBe(false);
  });

  test("at most 8 sessions; the oldest goes first", () => {
    let t = 0;
    const s = new AdminSessions(() => t++);
    const first = s.create();
    for (let i = 0; i < 8; i++) s.create();
    expect(s.size).toBe(8);
    expect(s.check(first.cookie, first.csrf)).toBe(false);
  });

  test("ten failed sign-ins a minute, then a pause", () => {
    let t = 0;
    const th = new LoginThrottle(() => t);
    for (let i = 0; i < 10; i++) th.fail();
    expect(th.blocked()).toBe(true);
    t += 60_001;
    expect(th.blocked()).toBe(false);
  });

  test("the cookie is read by its port-specific name and must be well formed", () => {
    const tok = "C".repeat(43);
    const req = (cookie: string) => new Request("http://127.0.0.1:8787/", { headers: { cookie } });
    expect(readSessionCookie(req(`other=1; sapi_session_8787=${tok}`), 8787)).toBe(tok);
    expect(readSessionCookie(req(`sapi_session_9999=${tok}`), 8787)).toBeNull();
    expect(readSessionCookie(req("sapi_session_8787=short"), 8787)).toBeNull();
  });
});
