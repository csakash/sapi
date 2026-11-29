/**
 * ARI-42 LOG-2: every alert rule exists and fires, stays quiet below its threshold, and can be
 * dismissed (until it happens again).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { type Alert, computeAlerts, dismissAlerts, fingerprintOf } from "../../src/alerts.ts";
import { createClient } from "../../src/auth.ts";
import { type Db, openDb, recordEvent } from "../../src/db.ts";
import { type RequestRecord, recordRequest } from "../../src/meter.ts";
import { tempRoot } from "../helpers.ts";

let root: string;
let db: Db;
let clientId: string;
beforeEach(() => {
  root = tempRoot("sapi-alerts-");
  db = openDb(join(root, "sapi.db"));
  clientId = createClient(db, { name: "agent-one" }).client.id;
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
function req(patch: Partial<RequestRecord> & { ua?: string; lang?: string } = {}): void {
  const headers = new Headers();
  if (patch.ua) headers.set("user-agent", patch.ua);
  if (patch.lang) headers.set("x-stainless-lang", patch.lang);
  const { ua: _ua, lang: _lang, ...rest } = patch;
  recordRequest(db, {
    id: `req_test${String(n++).padStart(12, "0")}`,
    clientId,
    receivedAt: Date.now(),
    door: "chat",
    provider: "claude-sub",
    status: "ok",
    httpStatus: 200,
    headers,
    ...rest,
  });
}

const rules = (alerts: Alert[]) => alerts.map((a) => a.rule);
const only = (rule: string) => computeAlerts(db).filter((a) => a.rule === rule);

test("blocked egress → serious, with the refused host cleaned", () => {
  recordEvent(db, "egress_blocked", {
    provider: "claude-sub",
    host: "evil.example<script>",
    port: 443,
    reason: "not_allowed",
  });
  const [a] = only("egress_blocked");
  expect(a).toMatchObject({ severity: "serious", title: "Blocked egress", count: 1 });
  expect(a!.text).toContain("evil.example?script?:443");
  expect(a!.text).not.toContain("<");
});

test("kill switch use → warning, naming what and from where", () => {
  recordEvent(db, "kill_switch_on", { scope: "client", target: clientId, actor: "dashboard" });
  const [a] = only("kill_switch");
  expect(a!.severity).toBe("warning");
  expect(a!.text).toContain("Client agent-one was paused from the dashboard");
});

test("invalid model output → serious, per client and provider per hour, with no output in it", () => {
  for (let i = 0; i < 2; i++)
    req({ status: "error", httpStatus: 502, errorKind: "invalid_output", provider: "chatgpt-sub" });
  const [a] = only("invalid_output");
  expect(a).toMatchObject({ severity: "serious", title: "Invalid model output", count: 2 });
  expect(a!.text).toContain("2 answers from ChatGPT to agent-one failed sapi's output check");
  expect(a!.text).toContain("instructions hidden in its input");
});

test("a budget halt → warning, grouped per client per hour", () => {
  for (let i = 0; i < 3; i++) req({ status: "rejected", httpStatus: 429, errorKind: "client_budget_exceeded" });
  const [a] = only("budget_halt");
  expect(a).toMatchObject({ severity: "warning", count: 3 });
  expect(a!.text).toContain("agent-one reached its daily budget; 3 requests were refused");
});

test("rate limiting fires at 10 refusals an hour, not before", () => {
  for (let i = 0; i < 9; i++) req({ status: "rejected", httpStatus: 429, errorKind: "rate_limited" });
  expect(only("rate_limited")).toHaveLength(0);
  req({ status: "rejected", httpStatus: 429, errorKind: "rate_limited" });
  expect(only("rate_limited")[0]!.count).toBe(10);
});

test("a provider usage limit → warning, for Claude and for ChatGPT", () => {
  req({ status: "rejected", httpStatus: 429, errorKind: "provider_window_exhausted" });
  recordEvent(db, "chatgpt_usage_limit", { paused_s: 900 });
  const texts = only("usage_limit").map((a) => a.text);
  expect(texts.some((t) => t.startsWith("Claude's usage limit"))).toBe(true);
  expect(texts.some((t) => t.startsWith("ChatGPT's usage limit"))).toBe(true);
});

test("bad keys fire at 5 in an hour", () => {
  recordEvent(db, "auth_failed", { count: 4 });
  expect(only("bad_keys")).toHaveLength(0);
  recordEvent(db, "auth_failed", { count: 1 });
  expect(only("bad_keys")[0]!.count).toBe(5);
});

test("refused cross-site requests and failed dashboard sign-ins fire at once", () => {
  recordEvent(db, "http_refused", { count: 3 });
  recordEvent(db, "admin_login_failed", {});
  expect(only("cross_site")[0]!.count).toBe(3);
  expect(only("dashboard_login")[0]!.severity).toBe("serious");
});

test("an unsafe Claude start → critical", () => {
  recordEvent(db, "child_unsafe_init", { provider: "claude-sub" });
  expect(only("unsafe_child")[0]!.severity).toBe("critical");
});

test("a request spike: 30 in 10 minutes with no history fires; the same at the usual rate doesn't", () => {
  const now = Date.now();
  const bucket = Math.floor(now / 600_000) * 600_000;
  for (let i = 0; i < 30; i++) req({ receivedAt: bucket + i });
  expect(only("request_spike")).toHaveLength(1);
  // A week of the same rate makes 30 per 10 minutes normal.
  for (let b = 1; b <= 1008; b += 1) for (let i = 0; i < 30; i++) req({ receivedAt: bucket - b * 600_000 - 1 - i });
  expect(only("request_spike").filter((a) => a.id.endsWith(`:${bucket}`))).toHaveLength(0);
}, 60_000);

test("a new SDK fingerprint fires; a version bump or the async client doesn't", () => {
  req({ ua: "OpenAI/Python 1.40.0", lang: "python" });
  req({ ua: "OpenAI/Python 1.41.0", lang: "python" });
  req({ ua: "AsyncOpenAI/Python 1.41.0", lang: "python" });
  expect(only("new_fingerprint")).toHaveLength(0);
  req({ ua: "curl/8.7.1" });
  const [a] = only("new_fingerprint");
  expect(a!.text).toContain("different software (curl) than usual (openai (python))");
  expect(fingerprintOf(null, null)).toBeNull();
});

test("a broken hash chain → critical", () => {
  const alerts = computeAlerts(db, Date.now(), {
    chain: {
      requests: { ok: false, rows: 3, brokenAtSeq: 4, reason: "row contents changed" },
      events: { ok: true, rows: 1 },
    },
  });
  expect(alerts.find((a) => a.rule === "chain_broken")).toMatchObject({
    severity: "critical",
    title: "Log tampering detected",
  });
});

test("dismissing hides an alert until it happens again; dismiss-all hides everything so far", async () => {
  recordEvent(db, "admin_login_failed", {});
  const [a] = only("dashboard_login");
  dismissAlerts(db, [a!.id], "dashboard");
  expect(only("dashboard_login")).toHaveLength(0);
  await Bun.sleep(5);
  recordEvent(db, "admin_login_failed", {});
  expect(only("dashboard_login")[0]!.count).toBe(2);
  recordEvent(db, "child_unsafe_init", {});
  await Bun.sleep(5);
  dismissAlerts(db, "all", "cli");
  expect(computeAlerts(db)).toHaveLength(0);
  expect(rules(computeAlerts(db))).toEqual([]);
});
