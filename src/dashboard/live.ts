/**
 * The dashboard's live feed (GET /api/live): new request rows, kill-switch changes and the alert
 * count, as server-sent events. Only signed-in dashboard sessions subscribe; at most 8 at a time.
 */
import type { LiveEvent } from "./types.ts";

export const MAX_LIVE_SUBSCRIBERS = 8;

type Listener = (e: LiveEvent) => void;

export class LiveHub {
  private readonly listeners = new Set<Listener>();

  get size(): number {
    return this.listeners.size;
  }

  /** Returns an unsubscribe function, or null when the subscriber limit is reached. */
  subscribe(fn: Listener): (() => void) | null {
    if (this.listeners.size >= MAX_LIVE_SUBSCRIBERS) return null;
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  publish(e: LiveEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        // a broken subscriber never affects the gateway
      }
    }
  }
}

const enc = new TextEncoder();

export function liveFrame(e: LiveEvent): Uint8Array {
  return enc.encode(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
}

export const LIVE_PING = enc.encode(": ping\n\n");
