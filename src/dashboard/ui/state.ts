/** The dashboard's state and the lookups every view shares. No DOM here. */
import type {
  Alert,
  ClientRow,
  OverviewResponse,
  ProvidersResponse,
  Range,
  RequestRow,
  ServerInfo,
  SwitchState,
} from "../types.ts";
import { num } from "./format.ts";

/** Copied from ../types.ts (UI code imports types only from there). */
export const RANGES: readonly Range[] = ["1h", "24h", "7d", "30d"];

export const RANGE_META: Record<Range, { label: string; prev: string }> = {
  "1h": { label: "last hour", prev: "previous hour" },
  "24h": { label: "last 24 hours", prev: "previous 24 hours" },
  "7d": { label: "last 7 days", prev: "previous 7 days" },
  "30d": { label: "last 30 days", prev: "previous 30 days" },
};

export type Tab = "overview" | "requests" | "clients" | "providers";
export const TABS: readonly Tab[] = ["overview", "requests", "clients", "providers"];

export type StatusFilter = "all" | "ok" | "error";

/** Provider filter: value sent to the API, label shown. */
export const PROVIDER_FILTERS: ReadonlyArray<readonly [string, string]> = [
  ["all", "All"],
  ["claude-sub", "Claude"],
  ["chatgpt-sub", "ChatGPT"],
];

export type RequestLog = { rows: RequestRow[]; total: number; next: number | null };

export const state = {
  tab: "overview" as Tab,
  range: "24h" as Range,
  /** "all" or a client id. */
  client: "all",
  /** "all" or a provider id. */
  provider: "all",
  live: true,
  chartTable: false,
  chartHover: false,
  reqStatus: "all" as StatusFilter,
  reqSearch: "",
  /** The client whose budget is being edited. */
  editing: null as string | null,
  drawerId: null as string | null,

  server: null as ServerInfo | null,
  /** Date.now() when `server` arrived, to keep the uptime ticking between fetches. */
  serverSeenAt: 0,
  switches: null as SwitchState | null,
  alertCount: null as number | null,
  overview: null as OverviewResponse | null,
  reqLog: null as RequestLog | null,
  clients: null as ClientRow[] | null,
  providers: null as ProvidersResponse | null,
  alerts: null as Alert[] | null,
  /** Every client seen in any response, by id: names and colours for request rows. */
  directory: new Map<string, ClientRow>(),
  /** Request ids that just arrived live, flashed once. */
  fresh: new Set<string>(),
};

export const isRange = (v: unknown): v is Range => typeof v === "string" && (RANGES as readonly string[]).includes(v);
export const isTab = (v: unknown): v is Tab => typeof v === "string" && (TABS as readonly string[]).includes(v);

/** Text for display from a value that should be a string. */
export function str(x: unknown, fallback = ""): string {
  if (typeof x === "string") return x;
  if (x === null || x === undefined) return fallback;
  if (typeof x === "number" || typeof x === "boolean") return String(x);
  return fallback;
}

export function arr<T>(x: unknown): T[] {
  return Array.isArray(x) ? (x as T[]) : [];
}

export function setServer(info: ServerInfo | null | undefined): void {
  if (!info || typeof info !== "object") return;
  state.server = info;
  state.serverSeenAt = Date.now();
}

export function rememberClients(list: unknown): void {
  for (const c of arr<ClientRow>(list)) {
    if (c && typeof c === "object" && typeof c.id === "string") state.directory.set(c.id, c);
  }
}

export function clientOf(id: unknown): ClientRow | undefined {
  return typeof id === "string" ? state.directory.get(id) : undefined;
}

/** A client's colour, only ever one of the fixed tokens --s0 … --s8. */
export function colorSlot(c: { color?: unknown } | undefined): number {
  const n = Number(c?.color);
  return Number.isInteger(n) && n >= 1 && n <= 8 ? n : 0;
}

export function clientColor(c: { color?: unknown } | undefined): string {
  return `var(--s${colorSlot(c)})`;
}

/** Fixed order: colour slots 1–8 first, then the grey ones by creation, then by name. */
export function orderClients<T extends { color?: unknown; createdAt?: unknown; name?: unknown }>(list: T[]): T[] {
  const slot = (c: T) => colorSlot(c) || 99;
  return list
    .slice()
    .sort(
      (a, b) =>
        slot(a) - slot(b) || num(a.createdAt) - num(b.createdAt) || str(a.name).localeCompare(str(b.name), "en"),
    );
}

const PROVIDER_NAMES = new Map<string, string>([
  ["claude-sub", "Claude"],
  ["chatgpt-sub", "ChatGPT"],
  ["fake", "Fake provider"],
]);

export function providerName(id: unknown): string {
  if (typeof id !== "string" || !id) return "—";
  return PROVIDER_NAMES.get(id) ?? id;
}

export function isPaused(providerId: string, fallback = false): boolean {
  const s = state.switches;
  if (!s) return fallback;
  return s.global === true || arr<string>(s.providers).includes(providerId);
}

/** Whether a live request row belongs in the table under the current filters. */
export function matchesFilters(r: RequestRow, full: boolean): boolean {
  if (state.client !== "all" && r.clientId !== state.client) return false;
  if (state.provider !== "all" && r.provider !== state.provider) return false;
  if (!full) return true;
  if (state.reqStatus === "ok" && r.status !== "ok") return false;
  if (state.reqStatus === "error" && num(r.httpStatus) < 400) return false;
  const q = state.reqSearch.trim().toLowerCase();
  if (q) {
    // The same fields the server searches (src/dashboard/stats.ts).
    const fields = [r.id, clientOf(r.clientId)?.name, r.modelAlias, r.modelId, r.errorKind, r.door, r.provider];
    if (!fields.some((v) => str(v).toLowerCase().includes(q))) return false;
  }
  return true;
}

export function filtersActive(): boolean {
  return state.client !== "all" || state.provider !== "all";
}
