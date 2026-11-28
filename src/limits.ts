/**
 * Subscription usage windows and the burn projection (plan §13 metrics, §14 limit cards).
 *
 * Claude reports its windows on every call (`rate_limit_event`), and the gateway stores each
 * reading in `limit_snapshots`. The projection is a straight line through the readings of the last
 * 30 minutes in the current window: when that line reaches 100% before the window resets, the card
 * warns. OpenAI reports no windows, so ChatGPT has no projection, only the pause after a limit hit.
 */
import type { Db } from "./db.ts";

export type Reading = { at: number; usedPct: number; resetsAt: number | null; source: "reported" | "estimated" };

export type Projection =
  | { status: "unknown"; text: string }
  | {
      status: "good" | "warning";
      text: string;
      slopePctPerMin: number;
      t100: number | null;
      atResetPct: number | null;
    };

const LABELS: Record<string, string> = {
  "5h": "5-hour window",
  weekly: "Weekly · all models",
  weekly_opus: "Weekly · Opus",
  weekly_sonnet: "Weekly · Sonnet",
};

export function windowLabel(window: string): string {
  return LABELS[window] ?? window.replace(/_/g, " ");
}

/** Readings older than this aren't shown. */
const KEEP_MS = 8 * 86_400_000;
export const PACE_MS = 30 * 60_000;
export const FIVE_HOURS_MS = 5 * 3_600_000;

type SnapshotRow = { window: string; used_pct: number; resets_at: number | null; source: string; at: number };

const toReading = (r: SnapshotRow): Reading => ({
  at: r.at,
  usedPct: r.used_pct,
  resetsAt: r.resets_at,
  source: r.source === "estimated" ? "estimated" : "reported",
});

/** The latest reading of each window a provider has reported recently. */
export function latestReadings(db: Db, provider: string, now = Date.now()): Map<string, Reading> {
  const rows = db
    .query(
      `SELECT s.window, s.used_pct, s.resets_at, s.source, s.at FROM limit_snapshots s
       JOIN (SELECT window, MAX(at) AS at FROM limit_snapshots WHERE provider = ? AND at >= ? GROUP BY window) m
         ON s.window = m.window AND s.at = m.at
       WHERE s.provider = ?`,
    )
    .all(provider, now - KEEP_MS, provider) as SnapshotRow[];
  return new Map(rows.map((r) => [r.window, toReading(r)]));
}

/** Readings of one window since `since`, oldest first. */
export function readingsSince(db: Db, provider: string, window: string, since: number): Reading[] {
  return (
    db
      .query(
        "SELECT window, used_pct, resets_at, source, at FROM limit_snapshots WHERE provider = ? AND window = ? AND at >= ? ORDER BY at",
      )
      .all(provider, window, since) as SnapshotRow[]
  ).map(toReading);
}

export function formatDuration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m} min`;
}

/**
 * Project the current window from its readings (oldest first). Only readings from the same window
 * (same reset time) count; the pace is measured over the last 30 minutes.
 */
export function project(readings: Reading[], now = Date.now()): Projection {
  const current = readings[readings.length - 1];
  if (!current) return { status: "unknown", text: "No readings yet. sapi reads the window on every Claude call." };
  if (current.resetsAt === null)
    return { status: "unknown", text: "The provider didn't say when this window resets, so there's no projection." };
  if (current.resetsAt <= now)
    return { status: "unknown", text: "The window has reset since the last reading. The next call reads it again." };
  if (current.usedPct >= 100) {
    return {
      status: "warning",
      text: `The window is used up. It resets in ${formatDuration(current.resetsAt - now)}.`,
      slopePctPerMin: 0,
      t100: current.at,
      atResetPct: null,
    };
  }
  const same = readings.filter((r) => r.resetsAt === current.resetsAt);
  const cutoff = now - PACE_MS;
  const recent = same.filter((r) => r.at >= cutoff);
  // Anchor on the last reading before the cutoff, if there is one, so the pace spans 30 minutes.
  const before = same.filter((r) => r.at < cutoff).pop();
  const first = before ?? recent[0];
  if (!first || first === current || current.at - first.at < 5 * 60_000) {
    return {
      status: "unknown",
      text: "Not enough readings in this window yet to project a pace (sapi needs a few minutes of calls).",
    };
  }
  const slope = (current.usedPct - first.usedPct) / ((current.at - first.at) / 60_000);
  const untilReset = current.resetsAt - now;
  if (slope <= 0.0001) {
    return {
      status: "good",
      text: `No growth in the last 30 minutes. At this pace you'll stay at ${Math.round(current.usedPct)}% until the window resets.`,
      slopePctPerMin: Math.max(0, slope),
      t100: null,
      atResetPct: current.usedPct,
    };
  }
  const t100 = now + ((100 - current.usedPct) / slope) * 60_000;
  if (t100 < current.resetsAt) {
    return {
      status: "warning",
      text: `At the last 30 minutes' pace you'll hit 100% in ${formatDuration(t100 - now)}, ${formatDuration(current.resetsAt - t100)} before the window resets.`,
      slopePctPerMin: slope,
      t100,
      atResetPct: null,
    };
  }
  const atReset = Math.min(100, current.usedPct + (slope * untilReset) / 60_000);
  return {
    status: "good",
    text: `At this pace you'll be at about ${Math.round(atReset)}% when the window resets.`,
    slopePctPerMin: slope,
    t100: null,
    atResetPct: atReset,
  };
}
