/** Number, time and size formatting for the dashboard. Pure functions; no DOM. */

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** A finite number from anything, or the fallback. Every API number goes through this first. */
export function num(x: unknown, fallback = 0): number {
  if (typeof x !== "number" && typeof x !== "string") return fallback;
  if (typeof x === "string" && x.trim() === "") return fallback;
  const v = Number(x);
  return Number.isFinite(v) ? v : fallback;
}

/** A finite number, or null when the value is missing or not a number. */
export function numOrNull(x: unknown): number | null {
  if (x === null || x === undefined) return null;
  const v = num(x, Number.NaN);
  return Number.isNaN(v) ? null : v;
}

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export const pad = (n: number): string => String(n).padStart(2, "0");

export function hm(t: number): string {
  const d = new Date(num(t));
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function hms(t: number): string {
  return `${hm(t)}:${pad(new Date(num(t)).getSeconds())}`;
}

export function md(t: number): string {
  const d = new Date(num(t));
  return `${MON[d.getMonth()]} ${d.getDate()}`;
}

export function dow(t: number): string {
  return DOW[new Date(num(t)).getDay()] ?? "";
}

export function fmtInt(n: unknown): string {
  const v = numOrNull(n);
  return v === null ? "—" : Math.round(v).toLocaleString("en-US");
}

/** 950 → "950", 1234 → "1.2K", 45_600 → "46K", 1_250_000 → "1.3M", 12_000_000 → "12M". */
export function compact(n: unknown): string {
  const v = numOrNull(n);
  if (v === null) return "—";
  const a = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e6) return `${sign}${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (a >= 1e4) return `${sign}${Math.round(a / 1e3)}K`;
  if (a >= 1e3) return `${sign}${(a / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  return `${sign}${Math.round(a)}`;
}

/** A fraction (0–1) as a percentage: pct(0.415) → "42%", pct(0.415, 1) → "41.5%". */
export function pct(frac: unknown, digits = 0): string {
  const v = numOrNull(frac);
  return v === null ? "—" : `${(v * 100).toFixed(digits)}%`;
}

/** A percentage (0–100) as text: pctOf(62.4) → "62%". */
export function pctOf(p: unknown, digits = 0): string {
  const v = numOrNull(p);
  return v === null ? "—" : `${v.toFixed(digits)}%`;
}

/** Milliseconds: 840 → "840 ms", 2300 → "2.3 s", 61_000 → "61 s"; null → "—". */
export function ms(v: unknown): string {
  const x = numOrNull(v);
  if (x === null) return "—";
  if (Math.abs(x) >= 1000) return `${(x / 1000).toFixed(Math.abs(x) >= 10_000 ? 0 : 1)} s`;
  return `${Math.round(x)} ms`;
}

export function usd(v: unknown): string {
  const x = numOrNull(v);
  if (x === null) return "—";
  if (x >= 1000) return `$${fmtInt(x)}`;
  if (x >= 100) return `$${x.toFixed(0)}`;
  return `$${x.toFixed(2)}`;
}

/** Minutes as "1h 05m" or "42 min". */
export function dur(mins: unknown): string {
  const m = Math.max(0, num(mins));
  const hh = Math.floor(m / 60);
  let mm = Math.round(m % 60);
  if (mm === 60) return `${hh + 1}h 00m`;
  if (hh) return `${hh}h ${pad(mm)}m`;
  mm = Math.max(0, mm);
  return `${mm} min`;
}

export function ago(t: unknown, now = Date.now()): string {
  const at = numOrNull(t);
  if (at === null) return "—";
  const s = (now - at) / 1000;
  if (s < 60) return `${Math.max(1, Math.round(s))}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** "14:05" today, "Mon 14:05" within a week, "Jan 3 14:05" further away. */
export function when(t: unknown, now = Date.now()): string {
  const at = numOrNull(t);
  if (at === null) return "—";
  if (sameDay(at, now)) return hm(at);
  if (Math.abs(at - now) < 6 * DAY) return `${dow(at)} ${hm(at)}`;
  return `${md(at)} ${hm(at)}`;
}

/** How long sapi has been up: "3d 4h", "4h 12m", "12m", "<1m". */
export function uptime(msv: unknown): string {
  const x = Math.max(0, num(msv));
  const d = Math.floor(x / DAY);
  const hh = Math.floor((x % DAY) / HOUR);
  const mm = Math.floor((x % HOUR) / MIN);
  if (d) return `${d}d ${hh}h`;
  if (hh) return `${hh}h ${mm}m`;
  if (mm) return `${mm}m`;
  return "<1m";
}

/** Relative change from prev to cur (0.12 = 12% up), or null when there's nothing to compare. */
export function relDelta(cur: unknown, prev: unknown): number | null {
  const c = numOrNull(cur);
  const p = numOrNull(prev);
  if (c === null || p === null || p === 0) return null;
  return (c - p) / Math.abs(p);
}

/** A bucket size in words: 300000 → "5 min", 3600000 → "hour", 21600000 → "6 hours". */
export function bucketUnit(size: unknown): string {
  const s = num(size);
  if (s >= DAY) return s === DAY ? "day" : `${Math.round(s / DAY)} days`;
  if (s >= HOUR) return s === HOUR ? "hour" : `${Math.round(s / HOUR)} hours`;
  return `${Math.max(1, Math.round(s / MIN))} min`;
}

/** Width of a bar as CSS text: a number clamped to 0–100 with one decimal. */
export function widthPct(frac: unknown): string {
  return `${clamp(num(frac) * 100, 0, 100).toFixed(1)}%`;
}
