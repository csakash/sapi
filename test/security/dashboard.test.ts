/**
 * ARI-42 MCP-3, INJ-3, SDLC-4, LOG-1: the dashboard and its admin API.
 *
 * - Sign-in only with a one-time code from `sapi dashboard`: used once, expires, throttled, failures
 *   recorded.
 * - Every /api call needs the HttpOnly, SameSite=Strict cookie AND the CSRF header; either alone
 *   is refused. A client key never gets in.
 * - The page is static with a strict CSP; API answers are JSON with nosniff; no secrets, no prompt
 *   text in any answer.
 * - Every change made from the dashboard is an event with actor "dashboard".
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLoginCode } from "../../src/dashboard/admin.ts";
import { DASHBOARD_CSP } from "../../src/dashboard/api.ts";
import { bearer, jsonOf, startTestGateway, type TestGateway } from "../helpers.ts";

let gw: TestGateway;
let base: string;
beforeAll(async () => {
  gw = await startTestGateway();
  base = `http://127.0.0.1:${gw.server.port}`;
});
afterAll(() => gw.cleanup());

type Session = { cookie: string; csrf: string; setCookie: string };

async function signIn(): Promise<Session> {
  const { code } = createLoginCode(gw.db);
  const r = await gw.post("/api/session", { code });
  expect(r.status).toBe(200);
  const setCookie = r.headers.get("set-cookie") ?? "";
  const { csrf } = await jsonOf(r);
  return { cookie: setCookie.split(";")[0]!, csrf, setCookie };
}

const api = (s: Session | null, path: string, init: RequestInit & { json?: unknown } = {}) => {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (s) {
    headers.cookie = s.cookie;
    headers["x-sapi-csrf"] = s.csrf;
  }
  if (init.json !== undefined) headers["content-type"] = "application/json";
  return fetch(base + path, {
    ...init,
    headers,
    ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
  });
};

const events = (kind: string) =>
  gw.db.query("SELECT detail_json FROM events WHERE kind = ? ORDER BY seq").all(kind) as Array<{ detail_json: string }>;

describe("the page", () => {
  test("is static, with a strict CSP and no data in it", async () => {
    gw.addClient("secret-sounding-client");
    const r = await gw.get("/");
    expect(r.status).toBe(200);
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).toBe(DASHBOARD_CSP);
    for (const bad of ["unsafe-inline", "unsafe-eval", "*", "data:", "http:"]) expect(csp).not.toContain(bad);
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    const html = await r.text();
    expect(html).not.toContain("secret-sounding-client");
    expect(html).not.toMatch(/<script>[^<]/);
    for (const asset of ["/ui/app.js", "/ui/app.css"]) {
      const a = await gw.get(asset);
      expect(a.status).toBe(200);
      expect(a.headers.get("content-security-policy")).toBe(DASHBOARD_CSP);
      expect(a.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect((await gw.get("/ui/other.js")).status).toBe(404);
  });

  test("a top-level navigation to / is allowed from another site, nothing else is", async () => {
    const nav = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    expect((await gw.get("/", nav)).status).toBe(200);
    expect((await gw.get("/ui/app.js", nav)).status).toBe(403);
    expect((await gw.get("/api/overview", nav)).status).toBe(403);
    expect((await gw.get("/", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })).status).toBe(403);
  });
});

describe("signing in", () => {
  test("a code works once", async () => {
    const { code } = createLoginCode(gw.db);
    expect((await gw.post("/api/session", { code })).status).toBe(200);
    const again = await gw.post("/api/session", { code });
    expect(again.status).toBe(401);
    expect((await jsonOf(again)).error.kind).toBe("unauthorized");
  });

  test("an expired code is refused", async () => {
    const { code } = createLoginCode(gw.db, Date.now() - 6 * 60_000);
    expect((await gw.post("/api/session", { code })).status).toBe(401);
  });

  test("a wrong code is refused and recorded, never echoed", async () => {
    const before = events("admin_login_failed").length;
    const wrong = "A".repeat(43);
    const r = await gw.post("/api/session", { code: wrong });
    expect(r.status).toBe(401);
    expect(await r.text()).not.toContain(wrong);
    expect(events("admin_login_failed").length).toBe(before + 1);
    expect(events("admin_login_failed").at(-1)!.detail_json).not.toContain(wrong);
  });

  test("the session cookie is HttpOnly, SameSite=Strict, host-only and named after the port", async () => {
    const s = await signIn();
    expect(s.setCookie).toStartWith(`sapi_session_${gw.server.port}=`);
    expect(s.setCookie).toContain("HttpOnly");
    expect(s.setCookie).toContain("SameSite=Strict");
    expect(s.setCookie).toContain("Path=/");
    expect(s.setCookie).toContain("Max-Age=86400");
    expect(s.setCookie.toLowerCase()).not.toContain("domain=");
  });

  test("sign-in from another origin is refused", async () => {
    const { code } = createLoginCode(gw.db);
    const r = await gw.post("/api/session", { code }, { origin: "http://evil.example" });
    expect(r.status).toBe(403);
  });

  test("sign-in needs a JSON body (a plain form can't send one)", async () => {
    const r = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "code=x",
    });
    expect(r.status).toBe(415);
  });
});

describe("the admin API", () => {
  const READS = [
    "/api/overview",
    "/api/requests",
    "/api/clients",
    "/api/providers",
    "/api/alerts",
    "/api/live",
    "/api/requests/req_AAAAAAAAAAAAAAAA",
  ];

  test("needs the cookie and the CSRF header together", async () => {
    const s = await signIn();
    for (const path of READS.filter((p) => p !== "/api/live" && !p.includes("req_"))) {
      expect({ path, none: (await api(null, path)).status }).toEqual({ path, none: 401 });
      expect((await api(null, path, { headers: { cookie: s.cookie } })).status).toBe(401);
      expect((await api(null, path, { headers: { "x-sapi-csrf": s.csrf } })).status).toBe(401);
      expect((await api(null, path, { headers: { cookie: s.cookie, "x-sapi-csrf": "B".repeat(43) } })).status).toBe(
        401,
      );
      const ok = await api(s, path);
      expect({ path, ok: ok.status }).toEqual({ path, ok: 200 });
      expect(ok.headers.get("content-type")).toStartWith("application/json");
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("a session from another session's cookie and token pair doesn't mix", async () => {
    const a = await signIn();
    const b = await signIn();
    expect((await api(null, "/api/alerts", { headers: { cookie: a.cookie, "x-sapi-csrf": b.csrf } })).status).toBe(401);
  });

  test("a client key never reaches it, even alongside a valid session", async () => {
    const key = gw.addClient("api-prober");
    const s = await signIn();
    for (const path of ["/", "/api/overview", "/api/clients"]) {
      expect((await gw.get(path, bearer(key))).status).toBe(403);
      expect((await api(s, path, { headers: bearer(key) })).status).toBe(403);
      expect((await api(s, path, { headers: { "x-api-key": key } })).status).toBe(403);
    }
  });

  test("cross-site calls are refused even with the session", async () => {
    const s = await signIn();
    expect((await api(s, "/api/overview", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    const r = await api(s, "/api/switches", {
      method: "POST",
      json: { scope: "global", target: "*", paused: true },
      headers: { origin: "http://localhost.evil.example" },
    });
    expect(r.status).toBe(403);
    expect(gw.gateway.paused.length).toBe(0);
  });

  test("a wrong Host is refused and recorded (at most one event every 10 s)", async () => {
    const fresh = await startTestGateway();
    try {
      const url = `http://127.0.0.1:${fresh.server.port}/api/overview`;
      for (let i = 0; i < 3; i++)
        expect((await fetch(url, { headers: { host: "rebind.example:8787" } })).status).toBe(403);
      const rows = fresh.db.query("SELECT detail_json FROM events WHERE kind = 'http_refused'").all() as Array<{
        detail_json: string;
      }>;
      expect(rows.length).toBe(1);
      expect(JSON.parse(rows[0]!.detail_json)).toEqual({ count: 1 });
    } finally {
      await fresh.cleanup();
    }
  });

  test("signing out ends the session", async () => {
    const s = await signIn();
    expect((await api(s, "/api/alerts")).status).toBe(200);
    const out = await api(s, "/api/session", { method: "DELETE" });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await api(s, "/api/alerts")).status).toBe(401);
  });

  test("bodies are validated strictly", async () => {
    const s = await signIn();
    const bad = await api(s, "/api/switches", { method: "POST", json: { scope: "global", paused: "yes" } });
    expect(bad.status).toBe(400);
    const extra = await api(s, "/api/clients", { method: "POST", json: { name: "x1", admin: true } });
    expect(extra.status).toBe(400);
    const reserved = await api(s, "/api/clients", { method: "POST", json: { name: "sapi-sneaky" } });
    expect(reserved.status).toBe(400);
    const q = await api(s, "/api/overview?range=99y");
    expect(q.status).toBe(400);
  });
});

describe("changes from the dashboard", () => {
  test("are recorded with actor dashboard", async () => {
    const s = await signIn();
    const created = await api(s, "/api/clients", {
      method: "POST",
      json: { name: "dash-made", budget: { requestsPerDay: 5 } },
    });
    expect(created.status).toBe(201);
    const { key, client } = await jsonOf(created);
    expect(key).toMatch(/^sk-sapi-/);
    expect(client.name).toBe("dash-made");
    expect(client.budget).toEqual({ requestsPerDay: 5 });
    expect((await api(s, "/api/clients/dash-made/rotate", { method: "POST", json: {} })).status).toBe(200);
    expect(
      (await api(s, "/api/clients/dash-made/budget", { method: "PUT", json: { budget: { tokensPerDay: 1000 } } }))
        .status,
    ).toBe(200);
    expect((await api(s, "/api/clients/dash-made/disable", { method: "POST", json: {} })).status).toBe(200);
    expect((await api(s, "/api/clients/dash-made/enable", { method: "POST", json: {} })).status).toBe(200);
    for (const kind of [
      "client_created",
      "client_key_rotated",
      "client_budget_changed",
      "client_disabled",
      "client_enabled",
    ]) {
      const last = events(kind).at(-1);
      expect({ kind, actor: JSON.parse(last!.detail_json).actor }).toEqual({ kind, actor: "dashboard" });
    }
  });

  test("a kill switch from the dashboard refuses the next call at once", async () => {
    const s = await signIn();
    const key = gw.addClient("switch-victim");
    const on = await api(s, "/api/switches", {
      method: "POST",
      json: { scope: "provider", target: "fake", paused: true },
    });
    expect(on.status).toBe(200);
    expect((await jsonOf(on)).switches.providers).toEqual(["fake"]);
    const r = await gw.post(
      "/v1/chat/completions",
      { model: "echo", messages: [{ role: "user", content: "hi" }] },
      bearer(key),
    );
    expect(r.status).toBe(503);
    expect(JSON.parse(events("kill_switch_on").at(-1)!.detail_json)).toMatchObject({
      scope: "provider",
      target: "fake",
      actor: "dashboard",
    });
    await api(s, "/api/switches", { method: "POST", json: { scope: "provider", target: "fake", paused: false } });
    expect(gw.gateway.paused.length).toBe(0);
  });
});

describe("what the API reveals", () => {
  test("no keys, hashes or prompt text, only metadata", async () => {
    const key = gw.addClient("leak-check");
    const canary = "prompt-canary-9f31 the user's private words";
    const chat = await gw.post(
      "/v1/chat/completions",
      { model: "echo", messages: [{ role: "user", content: canary }] },
      { ...bearer(key), "user-agent": '<img src=x onerror="alert(1)"> ![x](https://attacker.example/?d=1)' },
    );
    expect(chat.status).toBe(200);
    await chat.text();
    const s = await signIn();
    const hashes = (gw.db.query("SELECT key_hash FROM clients").all() as Array<{ key_hash: string }>).map(
      (r) => r.key_hash,
    );
    for (const path of [
      "/api/overview?range=1h",
      "/api/requests?range=1h",
      "/api/clients",
      "/api/providers",
      "/api/alerts",
    ]) {
      const text = await (await api(s, path)).text();
      expect(text).not.toContain(key);
      expect(text).not.toContain("prompt-canary-9f31");
      for (const h of hashes) expect(text).not.toContain(h);
    }
    // The hostile user agent is data in a JSON string; the page renders it as text only
    // (test/unit/dashboard-ui.test.ts).
    const rows = (await jsonOf(await api(s, "/api/requests?range=1h&q=echo"))).rows;
    expect(rows[0].userAgent).toContain("<img");
  });

  test("the live feed sends new requests to a signed-in page only", async () => {
    const s = await signIn();
    expect((await api(null, "/api/live")).status).toBe(401);
    const ac = new AbortController();
    const res = await api(s, "/api/live", { signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    const reader = res.body!.getReader();
    const key = gw.addClient("live-sender");
    await (
      await gw.post("/v1/chat/completions", { model: "echo", messages: [{ role: "user", content: "x" }] }, bearer(key))
    ).text();
    let buf = "";
    const dec = new TextDecoder();
    const deadline = Date.now() + 3000;
    while (!buf.includes("event: request") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
    }
    ac.abort();
    expect(buf).toContain("event: request");
    expect(buf).not.toContain(key);
  });
});

describe("sapi dashboard", () => {
  test("the code never goes on a command line; the 0600 redirect file is deleted once used", async () => {
    const { dashboardCmd } = await import("../../src/dashboard/cli.ts");
    const { parseConfig } = await import("../../src/config.ts");
    const { readFileSync, statSync, existsSync } = await import("node:fs");
    const cfg = parseConfig({
      listen: `127.0.0.1:${gw.server.port}`,
      models: { echo: { provider: "fake", model: "fake-echo-1" } },
    });
    const printed: string[] = [];
    let opened = "";
    let fileMode = 0;
    let fileText = "";
    const run = dashboardCmd([], gw.paths, cfg, {
      print: (s) => printed.push(s),
      waitMs: 5_000,
      open: (file) => {
        opened = file;
        fileMode = statSync(file).mode & 0o777;
        fileText = readFileSync(file, "utf8");
        // The "browser" uses the code from the file.
        const code = /#code=([A-Za-z0-9_-]{43})/.exec(fileText)![1]!;
        setTimeout(() => void gw.post("/api/session", { code }), 50);
        return true;
      },
    });
    expect(await run).toBe(0);
    expect(opened).toMatch(/dashboard-[0-9a-f]{16}\.html$/);
    expect(opened).not.toContain("code=");
    expect(fileMode).toBe(0o600);
    expect(fileText).toContain('http-equiv="refresh"');
    expect(fileText).not.toContain("<script");
    expect(existsSync(opened)).toBe(false);
    expect(printed.join("\n")).toContain("Signed in.");
  });

  test("the redirect page escapes the link", async () => {
    const { redirectPage } = await import("../../src/dashboard/cli.ts");
    expect(redirectPage('http://127.0.0.1:1/#code="><script>')).not.toContain('"><script>');
  });
});
