/**
 * Dashboard cards built from gateway state: subscription limits, providers, the egress allowlist
 * and the security posture (the same ground as `sapi doctor`, from the running gateway).
 */
import { listClients } from "../auth.ts";
import { type Db, recordEvent } from "../db.ts";
import type { Gateway } from "../gateway.ts";
import type { ChainResult } from "../hashchain.ts";
import { matchingSwitch, type SwitchTarget } from "../killswitch.ts";
import { FIVE_HOURS_MS, latestReadings, project, readingsSince, windowLabel } from "../limits.ts";
import { verifyLogs } from "../meter.ts";
import type { Paths } from "../paths.ts";
import type { Readiness } from "../providers/types.ts";
import { recordedBackend, type SecretBackend } from "../secrets.ts";
import { VERSION } from "../version.ts";
import type { AdminSessions, LoginThrottle } from "./admin.ts";
import type { LiveHub } from "./live.ts";
import { shareSince } from "./stats.ts";
import type {
  EgressRow,
  LimitCard,
  LimitWindowView,
  PostureCheck,
  ProviderInfo,
  ServerInfo,
  SwitchState,
} from "./types.ts";

const DAY = 86_400_000;
const PROVIDER_NAMES: Record<string, string> = {
  "claude-sub": "Claude",
  "chatgpt-sub": "ChatGPT",
  fake: "Fake (tests)",
};
export const SHOWN_PROVIDERS = ["claude-sub", "chatgpt-sub"] as const;

/** Allowed connections per provider and host, counted in memory since start (reset at midnight). */
export class EgressCounter {
  private day = 0;
  private readonly allowed = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  private roll(): void {
    const d = new Date(this.now());
    d.setHours(0, 0, 0, 0);
    if (d.getTime() !== this.day) {
      this.day = d.getTime();
      this.allowed.clear();
    }
  }

  noteAllowed(provider: string, host: string): void {
    this.roll();
    const k = `${provider}|${host}`;
    this.allowed.set(k, (this.allowed.get(k) ?? 0) + 1);
  }

  allowedToday(provider: string, host: string): number {
    this.roll();
    return this.allowed.get(`${provider}|${host}`) ?? 0;
  }
}

/** The hash chains, verified at most every 10 minutes (it reads both logs end to end). */
export class ChainCache {
  private last: { at: number; value: { requests: ChainResult; events: ChainResult } } | null = null;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  get(): { at: number; value: { requests: ChainResult; events: ChainResult } } {
    if (!this.last || this.now() - this.last.at > 10 * 60_000) {
      const value = verifyLogs(this.db);
      const broken = !value.requests.ok || !value.events.ok;
      if (broken && (this.last === null || (this.last.value.requests.ok && this.last.value.events.ok)))
        recordEvent(this.db, "log_chain_broken", {
          requests_ok: value.requests.ok,
          events_ok: value.events.ok,
        });
      this.last = { at: this.now(), value };
    }
    return this.last;
  }
}

export type DashboardContext = {
  gateway: Gateway;
  paths: Paths;
  port: number;
  url: string;
  startedAt: number;
  launcherName: string | null;
  sessions: AdminSessions;
  login: LoginThrottle;
  live: LiveHub;
  egress: EgressCounter;
  chain: ChainCache;
};

export function serverInfo(ctx: DashboardContext, now = Date.now()): ServerInfo {
  return {
    version: VERSION,
    url: ctx.url,
    startedAt: ctx.startedAt,
    now,
    models: Object.keys(ctx.gateway.cfg.models),
  };
}

export function switchState(db: Db, paused: SwitchTarget[]): SwitchState {
  const names = new Map(listClients(db).map((c) => [c.id, c.name]));
  return {
    global: paused.some((s) => s.scope === "global"),
    providers: paused.filter((s) => s.scope === "provider").map((s) => s.target),
    clients: paused.filter((s) => s.scope === "client").map((s) => names.get(s.target) ?? s.target),
  };
}

function inUse(ctx: DashboardContext, provider: string): boolean {
  return Object.values(ctx.gateway.cfg.models).some((m) => "provider" in m && m.provider === provider);
}

async function readiness(ctx: DashboardContext, provider: string, force = false) {
  const a = ctx.gateway.adapter(provider as never);
  if (!a) return { ready: false, health: "Not available in this build" };
  try {
    // The Claude adapter takes a "skip the cache" flag; others ignore the extra argument.
    const check = a.checkReady as (this: typeof a, skipCache?: boolean) => Promise<Readiness>;
    const r = await check.call(a, force);
    return r.ready
      ? { ready: true, health: r.detail }
      : { ready: false, health: `${r.reason.replace(/\.$/, "")}. Fix: ${r.fix}` };
  } catch {
    return { ready: false, health: "The readiness check failed. Run: sapi doctor" };
  }
}

export async function limitCards(ctx: DashboardContext, now = Date.now()): Promise<LimitCard[]> {
  const { gateway } = ctx;
  const out: LimitCard[] = [];
  for (const provider of SHOWN_PROVIDERS) {
    if (!inUse(ctx, provider)) continue;
    const adapter = gateway.adapter(provider);
    const r = await readiness(ctx, provider);
    const paused = matchingSwitch(gateway.paused, "", provider) !== null;
    const latest = latestReadings(gateway.db, provider, now);
    for (const l of adapter?.limits() ?? []) {
      // Live values the adapter holds but hasn't stored (ChatGPT's pause after a limit hit).
      const prev = latest.get(l.window);
      if (!prev || prev.at < now - 60_000)
        latest.set(l.window, {
          at: now,
          usedPct: l.usedPct,
          resetsAt: l.resetsAt ? Date.parse(l.resetsAt) : null,
          source: l.source,
        });
    }
    const windows: LimitWindowView[] = [...latest.entries()]
      .sort(([a], [b]) => (a === "5h" ? -1 : b === "5h" ? 1 : a.localeCompare(b)))
      .map(([window, rd]) => ({
        window,
        label: windowLabel(window),
        usedPct: rd.usedPct,
        resetsAt: rd.resetsAt,
        source: rd.source,
        at: rd.at,
        stale: rd.resetsAt !== null && rd.resetsAt <= now,
      }));
    const five = latest.get("5h");
    const windowEnd = five?.resetsAt && five.resetsAt > now ? five.resetsAt : null;
    const windowStart = windowEnd ? windowEnd - FIVE_HOURS_MS : null;
    const samples = windowStart
      ? readingsSince(gateway.db, provider, "5h", windowStart)
          .filter((x) => x.resetsAt === five?.resetsAt)
          .map((x) => ({ t: x.at, v: x.usedPct }))
      : [];
    const projection =
      provider === "chatgpt-sub"
        ? {
            status: "unknown" as const,
            text: "OpenAI reports no usage windows, so there's nothing to project. A limit hit pauses ChatGPT for 15 minutes.",
          }
        : project(windowStart ? readingsSince(gateway.db, provider, "5h", windowStart) : five ? [five] : [], now);
    out.push({
      provider,
      name: PROVIDER_NAMES[provider] ?? provider,
      ready: r.ready,
      health: r.health,
      paused,
      windows,
      projection,
      samples,
      windowStart,
      windowEnd,
      share: shareSince(gateway.db, provider, windowStart ?? now - FIVE_HOURS_MS),
      note:
        provider === "chatgpt-sub"
          ? "OpenAI reports no usage windows. On Plus the 5-hour limit is shared with your other ChatGPT apps; Pro has none."
          : windows.length === 0
            ? "No readings yet: the Claude CLI reports the windows on every call."
            : "Windows count all your Claude use, not only sapi's. The bars below are sapi's share.",
    });
  }
  return out;
}

/** The secret store in use: the configured one, or the one "auto" recorded at its first write. */
function storeBackend(ctx: DashboardContext): SecretBackend | null {
  const b = ctx.gateway.cfg.secrets.backend;
  return b === "auto" ? recordedBackend(ctx.paths) : b;
}

function egressHosts(ctx: DashboardContext, provider: string): string[] {
  return ctx.gateway.adapter(provider as never)?.manifest.egressHosts ?? [];
}

export async function providerInfos(ctx: DashboardContext, force: string | null = null): Promise<ProviderInfo[]> {
  const { gateway, paths } = ctx;
  const out: ProviderInfo[] = [];
  for (const id of SHOWN_PROVIDERS) {
    const adapter = gateway.adapter(id);
    if (!adapter) continue;
    const used = inUse(ctx, id);
    const r = used ? await readiness(ctx, id, force === id) : { ready: false, health: "Not set up" };
    const hosts = egressHosts(ctx, id);
    const backend = storeBackend(ctx);
    const storeName =
      backend === "os"
        ? process.platform === "darwin"
          ? "macOS Keychain"
          : "Secret Service"
        : backend === "systemd-creds"
          ? "systemd-creds (encrypted files)"
          : backend === "file"
            ? "0600 file in sapi's config folder"
            : "Nothing stored yet";
    const details: Array<[string, string]> =
      id === "claude-sub"
        ? [
            ["Sign-in", "Managed by the claude CLI in sapi's own profile. sapi never reads it."],
            ["Profile", paths.claudeProfileDir],
            ["Status", r.health],
            [
              "Isolation",
              ctx.launcherName && ctx.launcherName !== "none"
                ? `${ctx.launcherName} sandbox · scrubbed env · empty working dir · no tools, no MCP`
                : "Reduced: no sandbox (confinement = best-effort) · scrubbed env · no tools, no MCP",
            ],
            ["Egress", `${hosts.join(", ")} only, through sapi's proxy`],
            ["Limits", "Read from the CLI on every call"],
          ]
        : [
            ["Sign-in", r.health],
            ["Token storage", storeName],
            ["Data", "store: false on every call; no metadata, user or tools sent"],
            ["Limits", "Not reported by OpenAI; a limit hit pauses ChatGPT for 15 minutes"],
            ["Egress", `${hosts.join(", ")} only, through sapi's own proxy`],
          ];
    out.push({
      id,
      name: id === "claude-sub" ? "Claude subscription" : "ChatGPT subscription",
      kind: adapter.manifest.kind,
      inUse: used,
      ready: r.ready,
      health: r.health,
      details,
      models: Object.entries(gateway.cfg.models)
        .filter(([, m]) => "provider" in m && m.provider === id)
        .map(([alias, m]) => ({ alias, model: "model" in m ? m.model : "" })),
      inFlight: gateway.inflight.countForProvider(id),
      paused: matchingSwitch(gateway.paused, "", id) !== null,
      egressHosts: hosts,
    });
  }
  return out;
}

function startOfToday(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function egressRows(ctx: DashboardContext, now = Date.now()): EgressRow[] {
  const rows: EgressRow[] = [];
  const blocked = ctx.gateway.db
    .query(
      `SELECT json_extract(detail_json, '$.provider') AS provider, json_extract(detail_json, '$.host') AS host,
              COUNT(*) AS n, MAX(at) AS last
       FROM events WHERE kind = 'egress_blocked' AND at >= ? GROUP BY provider, host ORDER BY last DESC LIMIT 50`,
    )
    .all(startOfToday(now)) as Array<{ provider: string | null; host: string | null; n: number; last: number }>;
  for (const id of SHOWN_PROVIDERS) {
    if (!inUse(ctx, id)) continue;
    for (const host of egressHosts(ctx, id)) {
      const b = blocked.find((x) => x.provider === id && x.host === host);
      rows.push({
        host,
        provider: id,
        allowed: true,
        allowedToday: ctx.egress.allowedToday(id, host),
        blockedToday: b?.n ?? 0,
        lastBlockedAt: b?.last ?? null,
      });
    }
  }
  for (const b of blocked) {
    const host = String(b.host ?? "")
      .replace(/[^A-Za-z0-9.:[\]-]/g, "?")
      .slice(0, 253);
    const provider = String(b.provider ?? "");
    if (rows.some((r) => r.provider === provider && r.host === host)) continue;
    rows.push({
      host: host || "(unknown host)",
      provider,
      allowed: false,
      allowedToday: 0,
      blockedToday: b.n,
      lastBlockedAt: b.last,
    });
  }
  return rows;
}

export function postureChecks(ctx: DashboardContext, now = Date.now()): PostureCheck[] {
  const { gateway } = ctx;
  const db = gateway.db;
  const today = startOfToday(now);
  const refused = (
    db
      .query(
        "SELECT COALESCE(SUM(COALESCE(json_extract(detail_json, '$.count'), 1)), 0) AS n FROM events WHERE kind = 'http_refused' AND at >= ?",
      )
      .get(today) as { n: number }
  ).n;
  const clients = listClients(db);
  const active = clients.filter((c) => !c.disabled && (c.expiresAt === null || c.expiresAt > now));
  const oldestDays = active.length ? Math.floor((now - Math.min(...active.map((c) => c.createdAt))) / DAY) : 0;
  const blocked = (
    db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'egress_blocked' AND at >= ?").get(today) as { n: number }
  ).n;
  const hosts = SHOWN_PROVIDERS.filter((p) => inUse(ctx, p)).flatMap((p) => egressHosts(ctx, p));
  const chain = ctx.chain.get();
  const chainOk = chain.value.requests.ok && chain.value.events.ok;
  const backend = storeBackend(ctx);
  const launcher = ctx.launcherName;
  const paused = gateway.paused;
  const checks: PostureCheck[] = [
    {
      status: "good",
      label: "Network exposure",
      detail: `Listening on ${ctx.url.replace(/^http:\/\//, "")} only · no remote access`,
    },
    {
      status: "good",
      label: "Host and Origin checks",
      detail: `On · ${refused} cross-site or wrong-Host ${refused === 1 ? "request" : "requests"} refused today`,
    },
    {
      status: oldestDays > 180 ? "warning" : "good",
      label: "Client keys",
      detail: active.length
        ? `${active.length} active · stored as hashes · oldest ${oldestDays} days${oldestDays > 180 ? " (rotate keys older than 180 days)" : ""}`
        : "No active keys",
    },
    { status: "good", label: "Dashboard", detail: "Loopback only · one-time sign-in code · CSRF token on every call" },
    {
      status: blocked ? "warning" : "good",
      label: "Egress allowlist",
      detail: `${hosts.length} hosts allowed · ${blocked} blocked ${blocked === 1 ? "attempt" : "attempts"} today`,
    },
    {
      status: "good",
      label: "Secrets",
      detail:
        backend === "os"
          ? `${process.platform === "darwin" ? "macOS Keychain" : "Secret Service"} · provider sign-ins only`
          : backend === "systemd-creds"
            ? "systemd-creds · encrypted at rest"
            : backend === "file"
              ? "0600 file · no OS keychain was available"
              : "No provider sign-ins stored by sapi",
    },
    inUse(ctx, "claude-sub")
      ? launcher && launcher !== "none"
        ? {
            status: "good",
            label: "Claude isolation",
            detail: `${launcher} sandbox · scrubbed env · empty working dir · no tools, no MCP`,
          }
        : {
            status: "serious",
            label: "Claude isolation",
            detail: "No sandbox: the Claude process runs with reduced isolation",
          }
      : { status: "good", label: "Claude isolation", detail: "Claude isn't set up" },
    chainOk
      ? {
          status: "good",
          label: "Request log",
          detail: `Hash chain verified ${Math.max(0, Math.round((now - chain.at) / 60_000))} min ago · ${chain.value.requests.rows} requests, ${chain.value.events.rows} events`,
        }
      : {
          status: "critical",
          label: "Request log",
          detail: "The hash chain is broken: a row was changed outside sapi. Run: sapi doctor",
        },
    paused.length
      ? { status: "warning", label: "Kill switches", detail: `${paused.length} on: ${describeSwitches(db, paused)}` }
      : { status: "good", label: "Kill switches", detail: "All providers and clients accepting requests" },
    { status: "good", label: "Telemetry", detail: "None. sapi never phones home." },
  ];
  return checks;
}

function describeSwitches(db: Db, paused: SwitchTarget[]): string {
  const s = switchState(db, paused);
  const parts: string[] = [];
  if (s.global) parts.push("everything");
  for (const p of s.providers) parts.push(PROVIDER_NAMES[p] ?? p);
  for (const c of s.clients) parts.push(`client ${c}`);
  return parts.join(", ");
}
