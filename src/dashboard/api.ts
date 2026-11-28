/**
 * The dashboard and its admin API (plan §8, §14). Served by the same loopback-only server, after
 * the Host and Origin checks.
 *
 *   GET  /                 the static page (no data in it), with a strict CSP
 *   GET  /ui/app.js|css    its script and styles
 *   POST /api/session      trade a one-time code from `sapi dashboard` for a session
 *   *    /api/*            everything else: the session cookie AND the x-sapi-csrf header
 *
 * A client key can never call any of it (ARI-42 MCP-3). Every change made here is recorded as an
 * event with actor "dashboard" (SDLC-4, LOG-1). Responses carry metadata only: no prompt or reply
 * text, no key hashes, no provider tokens; a full client key appears only once, in the response
 * that created it.
 */
import type { Server } from "bun";
import { z } from "zod";
import { computeAlerts, dismissAlerts } from "../alerts.ts";
import {
  BudgetSchema,
  CLIENT_NAME_RE,
  createClient,
  findClientByName,
  rotateClientKey,
  ScopeSchema,
  setClientBudget,
  setClientDisabled,
} from "../auth.ts";
import { GatewayError } from "../canonical.ts";
import { PROVIDERS } from "../config.ts";
import { recordEvent } from "../db.ts";
import { readJsonBody } from "../http-guards.ts";
import { setPaused } from "../killswitch.ts";
import { clearedCookie, consumeLoginCode, readSessionCookie, SESSION_MAX_MS, sessionCookie } from "./admin.ts";
import { LIVE_PING, liveFrame } from "./live.ts";
import { clientRows, errorCounts, type Filters, kpis, listRequests, requestById, series } from "./stats.ts";
import type {
  AlertsResponse,
  ClientResponse,
  ClientsResponse,
  KeyResponse,
  OverviewResponse,
  ProvidersResponse,
  RecheckResponse,
  RequestResponse,
  RequestsResponse,
  SessionResponse,
  SwitchesResponse,
} from "./types.ts";
import { UI_FILES } from "./ui.generated.ts";
import {
  type DashboardContext,
  egressRows,
  limitCards,
  postureChecks,
  providerInfos,
  serverInfo,
  switchState,
} from "./views.ts";

/** The page's policy: its own script and styles only; no inline code, no outside images or calls. */
export const DASHBOARD_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const MAX_ADMIN_BODY = 64 * 1024;

export function isDashboardPath(path: string): boolean {
  return path === "/" || path === "/api" || path.startsWith("/api/") || path.startsWith("/ui/");
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "content-type": "application/json; charset=utf-8" },
  });
}

/** Admin API errors: `{ error: { kind, message } }`. Messages are fixed strings. */
export function adminError(e: unknown): Response {
  const ge = e instanceof GatewayError ? e : null;
  if (!ge) return json({ error: { kind: "internal_error", message: "Internal error." } }, 500);
  const headers: Record<string, string> = {};
  if (ge.retryAfterSec !== undefined) headers["retry-after"] = String(ge.retryAfterSec);
  return json({ error: { kind: ge.kind, message: ge.message } }, ge.status === 499 ? 400 : ge.status, headers);
}

function asset(name: keyof typeof UI_FILES, type: string): Response {
  return new Response(UI_FILES[name], {
    headers: { "content-type": type, "content-security-policy": DASHBOARD_CSP },
  });
}

const badRequest = (msg: string) => new GatewayError("bad_request", msg);

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  const raw = await readJsonBody(req, MAX_ADMIN_BODY);
  const r = schema.safeParse(raw);
  if (!r.success) throw badRequest("The request body isn't valid for this action.");
  return r.data;
}

const RangeQ = z.enum(["1h", "24h", "7d", "30d"]).default("24h");
const ClientQ = z
  .string()
  .regex(/^(all|cli_[A-Za-z0-9_-]{16})$/)
  .default("all");
const ProviderQ = z.enum(["all", ...PROVIDERS]).default("all");
const TzQ = z.coerce.number().int().min(-840).max(840).default(0);

const FiltersQ = z.object({ range: RangeQ, client: ClientQ, provider: ProviderQ, tz: TzQ });
const RequestsQ = FiltersQ.extend({
  status: z.enum(["all", "ok", "error"]).default("all"),
  q: z.string().max(100).default(""),
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

function query<T>(url: URL, schema: z.ZodType<T>): T {
  const raw: Record<string, string> = {};
  for (const [k, v] of url.searchParams) raw[k] = v;
  const r = schema.safeParse(raw);
  if (!r.success) throw badRequest("A query parameter isn't valid.");
  return r.data;
}

function filters(q: z.infer<typeof FiltersQ>): Filters {
  return {
    range: q.range,
    clientId: q.client === "all" ? null : q.client,
    provider: q.provider === "all" ? null : q.provider,
    tzOffsetMin: q.tz,
  };
}

const NewClientBody = z
  .object({
    name: z.string().regex(CLIENT_NAME_RE),
    budget: BudgetSchema.optional(),
    scope: ScopeSchema.optional(),
    expiresInDays: z.number().int().min(1).max(3650).optional(),
  })
  .strict();
const BudgetBody = z.object({ budget: BudgetSchema }).strict();
const SwitchBody = z
  .object({
    scope: z.enum(["global", "provider", "client"]),
    target: z.string().max(64),
    paused: z.boolean(),
  })
  .strict();
const DismissBody = z.union([
  z.object({ ids: z.array(z.string().max(200)).min(1).max(100) }).strict(),
  z.object({ all: z.literal(true) }).strict(),
]);
const LoginBody = z.object({ code: z.string().max(100) }).strict();
const EmptyBody = z.object({}).strict();

function requireSession(ctx: DashboardContext, req: Request): void {
  const cookie = readSessionCookie(req, ctx.port);
  if (!ctx.sessions.check(cookie, req.headers.get("x-sapi-csrf")))
    throw new GatewayError("unauthorized", "Sign in to the dashboard: run sapi dashboard in a terminal.");
}

function clientRow(ctx: DashboardContext, id: string) {
  const f: Filters = { range: "24h", clientId: id, provider: null, tzOffsetMin: 0 };
  const row = clientRows(ctx.gateway.db, f)[0];
  if (!row) throw new GatewayError("not_found", "No such client.");
  return row;
}

function namedClient(ctx: DashboardContext, name: string) {
  if (!CLIENT_NAME_RE.test(name)) throw badRequest("That isn't a valid client name.");
  const c = findClientByName(ctx.gateway.db, name);
  if (!c) throw new GatewayError("not_found", "No client with that name.");
  if (c.name.startsWith("sapi-"))
    throw new GatewayError("forbidden", "Clients named sapi-… are managed by sapi itself.");
  return c;
}

export async function handleDashboard(ctx: DashboardContext, req: Request, srv: Server<undefined>): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  const db = ctx.gateway.db;

  // A client key never reaches the admin surface, even with a valid session alongside it.
  if (req.headers.has("authorization") || req.headers.has("x-api-key"))
    throw new GatewayError("forbidden", "Client keys can't use the dashboard or the admin API.");

  if (path === "/" || path.startsWith("/ui/")) {
    if (method !== "GET" && method !== "HEAD") throw new GatewayError("method_not_allowed", "Use GET.");
    if (path === "/") return asset("index.html", "text/html; charset=utf-8");
    if (path === "/ui/app.js") return asset("app.js", "text/javascript; charset=utf-8");
    if (path === "/ui/app.css") return asset("app.css", "text/css; charset=utf-8");
    throw new GatewayError("not_found", "Not found.");
  }

  if (path === "/api/session" && method === "POST") {
    if (ctx.login.blocked())
      throw new GatewayError("rate_limited", "Too many sign-in attempts. Wait a minute.", { retryAfterSec: 60 });
    const { code } = await body(req, LoginBody);
    if (!consumeLoginCode(db, code)) {
      ctx.login.fail();
      recordEvent(db, "admin_login_failed", {});
      throw new GatewayError(
        "unauthorized",
        "That sign-in code is wrong, used or expired. Run sapi dashboard for a new one.",
      );
    }
    const s = ctx.sessions.create();
    recordEvent(db, "admin_login", {});
    const out: SessionResponse = { csrf: s.csrf, expiresAt: s.expiresAt };
    return json(out, 200, { "set-cookie": sessionCookie(ctx.port, s.cookie, SESSION_MAX_MS) });
  }

  requireSession(ctx, req);
  const now = Date.now();

  if (path === "/api/session" && method === "DELETE") {
    ctx.sessions.revoke(readSessionCookie(req, ctx.port));
    recordEvent(db, "admin_logout", {});
    return new Response(null, { status: 204, headers: { "set-cookie": clearedCookie(ctx.port) } });
  }

  if (method === "GET" && path === "/api/overview") {
    const f = filters(query(url, FiltersQ));
    const limits = await limitCards(ctx, now);
    const claude = limits.find((l) => l.provider === "claude-sub");
    const share = new Map((claude?.share ?? []).map((s) => [s.clientId, s.frac]));
    const out: OverviewResponse = {
      server: serverInfo(ctx, now),
      switches: switchState(db, ctx.gateway.paused),
      alertCount: computeAlerts(db, now, { chain: ctx.chain.get().value }).length,
      limits,
      kpis: kpis(db, f, now),
      series: series(db, f, now),
      errors: errorCounts(db, f, now),
      clients: clientRows(db, f, now, share),
      recent: listRequests(db, { ...f, status: "all", q: "", before: null, limit: 8 }, now).rows,
    };
    return json(out);
  }

  if (method === "GET" && path === "/api/requests") {
    const q = query(url, RequestsQ);
    const out: RequestsResponse = listRequests(
      db,
      { ...filters(q), status: q.status, q: q.q, before: q.before ?? null, limit: q.limit },
      now,
    );
    return json(out);
  }

  const reqMatch = /^\/api\/requests\/(req_[A-Za-z0-9_-]{16})$/.exec(path);
  if (method === "GET" && reqMatch) {
    const row = requestById(db, reqMatch[1]!);
    if (!row) throw new GatewayError("not_found", "No such request.");
    const out: RequestResponse = { row };
    return json(out);
  }

  if (path === "/api/clients") {
    if (method === "GET") {
      const q = query(url, z.object({ range: RangeQ, tz: TzQ }));
      const out: ClientsResponse = {
        server: serverInfo(ctx, now),
        clients: clientRows(db, { range: q.range, clientId: null, provider: null, tzOffsetMin: q.tz }, now).filter(
          (c) => !c.name.startsWith("sapi-"),
        ),
      };
      return json(out);
    }
    if (method === "POST") {
      const b = await body(req, NewClientBody);
      if (b.name.startsWith("sapi-"))
        throw badRequest('Client names starting with "sapi-" are reserved for sapi itself.');
      if (findClientByName(db, b.name)) throw badRequest("A client with that name already exists.");
      const { client, key } = createClient(
        db,
        {
          name: b.name,
          ...(b.budget ? { budget: b.budget } : {}),
          ...(b.scope ? { scope: b.scope } : {}),
          expiresAt: b.expiresInDays ? now + b.expiresInDays * 86_400_000 : null,
        },
        "dashboard",
      );
      const out: KeyResponse = { client: clientRow(ctx, client.id), key };
      return json(out, 201);
    }
    throw new GatewayError("method_not_allowed", "Use GET or POST.");
  }

  const clientMatch = /^\/api\/clients\/([^/]{1,64})\/(rotate|disable|enable|budget)$/.exec(path);
  if (clientMatch) {
    const c = namedClient(ctx, decodeURIComponent(clientMatch[1]!));
    const action = clientMatch[2];
    if (action === "budget") {
      if (method !== "PUT") throw new GatewayError("method_not_allowed", "Use PUT.");
      const b = await body(req, BudgetBody);
      setClientBudget(db, c.name, b.budget, "dashboard");
      const out: ClientResponse = { client: clientRow(ctx, c.id) };
      return json(out);
    }
    if (method !== "POST") throw new GatewayError("method_not_allowed", "Use POST.");
    await body(req, EmptyBody);
    if (action === "rotate") {
      const key = rotateClientKey(db, c.name, "dashboard");
      const out: KeyResponse = { client: clientRow(ctx, c.id), key };
      return json(out);
    }
    setClientDisabled(db, c.name, action === "disable", "dashboard");
    const out: ClientResponse = { client: clientRow(ctx, c.id) };
    return json(out);
  }

  if (method === "GET" && path === "/api/providers") {
    const out: ProvidersResponse = {
      server: serverInfo(ctx, now),
      switches: switchState(db, ctx.gateway.paused),
      providers: await providerInfos(ctx),
      egress: egressRows(ctx, now),
      posture: postureChecks(ctx, now),
    };
    return json(out);
  }

  const recheck = /^\/api\/providers\/([a-z-]{1,32})\/recheck$/.exec(path);
  if (recheck) {
    if (method !== "POST") throw new GatewayError("method_not_allowed", "Use POST.");
    await body(req, EmptyBody);
    const provider = (await providerInfos(ctx, recheck[1]!)).find((p) => p.id === recheck[1]);
    if (!provider) throw new GatewayError("not_found", "No such provider.");
    const out: RecheckResponse = { provider };
    return json(out);
  }

  if (path === "/api/switches") {
    if (method !== "POST") throw new GatewayError("method_not_allowed", "Use POST.");
    const b = await body(req, SwitchBody);
    let target = "*";
    if (b.scope === "provider") {
      if (!(PROVIDERS as readonly string[]).includes(b.target)) throw badRequest("Unknown provider.");
      target = b.target;
    }
    if (b.scope === "client") target = namedClient(ctx, b.target).id;
    setPaused(db, { scope: b.scope, target }, b.paused, "dashboard");
    ctx.gateway.refreshSwitches();
    const out: SwitchesResponse = { switches: switchState(db, ctx.gateway.paused) };
    return json(out);
  }

  if (path === "/api/alerts" && method === "GET") {
    const out: AlertsResponse = { alerts: computeAlerts(db, now, { chain: ctx.chain.get().value }) };
    return json(out);
  }
  if (path === "/api/alerts/dismiss") {
    if (method !== "POST") throw new GatewayError("method_not_allowed", "Use POST.");
    const b = await body(req, DismissBody);
    dismissAlerts(db, "all" in b ? "all" : b.ids, "dashboard");
    const out: AlertsResponse = { alerts: computeAlerts(db, Date.now(), { chain: ctx.chain.get().value }) };
    return json(out);
  }

  if (path === "/api/live" && method === "GET") return live(ctx, req, srv);

  throw new GatewayError("not_found", "Not found.");
}

function live(ctx: DashboardContext, req: Request, srv: Server<undefined>): Response {
  const cookie = readSessionCookie(req, ctx.port);
  const csrf = req.headers.get("x-sapi-csrf");
  let unsubscribe: (() => void) | null = null;
  let ping: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    unsubscribe?.();
    unsubscribe = null;
    if (ping) clearInterval(ping);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      unsubscribe = ctx.live.subscribe((e) => {
        try {
          controller.enqueue(liveFrame(e));
        } catch {
          stop();
        }
      });
      if (!unsubscribe) {
        controller.enqueue(new TextEncoder().encode("event: busy\ndata: {}\n\n"));
        controller.close();
        return;
      }
      controller.enqueue(LIVE_PING);
      ping = setInterval(() => {
        // A session that was signed out or expired stops its feed.
        if (!ctx.sessions.check(cookie, csrf)) {
          stop();
          try {
            controller.close();
          } catch {
            // already closed
          }
          return;
        }
        try {
          controller.enqueue(LIVE_PING);
        } catch {
          stop();
        }
      }, 15_000);
    },
    cancel: stop,
  });
  req.signal.addEventListener("abort", stop, { once: true });
  srv.timeout(req, 0);
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
  });
}
