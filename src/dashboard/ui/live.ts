/**
 * GET /api/live, read with fetch and a stream reader (EventSource can't send the CSRF header).
 * Reconnects with backoff, capped at 30 s; stops when told to (Live off, tab hidden, signed out).
 */
import { authHeaders } from "./api.ts";

export type SseFrame = { event: string; data: string };

/** Largest amount of text held while waiting for the end of a frame. */
const MAX_PENDING = 1_000_000;

/** An incremental parser for text/event-stream. Comment lines (`: ping`) are skipped. */
export class SseParser {
  private buf = "";
  private event = "";
  private data: string[] = [];

  /** Feed a chunk; returns every frame it completed. Throws if a frame grows past 1 MB. */
  push(chunk: string): SseFrame[] {
    this.buf += chunk;
    const out: SseFrame[] = [];
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.buf);
      if (!m) break;
      // A lone \r at the very end may be the first half of \r\n: wait for the next chunk.
      if (m[0] === "\r" && m.index === this.buf.length - 1) break;
      const line = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      this.line(line, out);
    }
    if (this.buf.length + this.data.reduce((s, d) => s + d.length, 0) > MAX_PENDING) {
      this.reset();
      throw new Error("event stream frame too large");
    }
    return out;
  }

  reset(): void {
    this.buf = "";
    this.event = "";
    this.data = [];
  }

  private line(line: string, out: SseFrame[]): void {
    if (line === "") {
      if (this.data.length) out.push({ event: this.event || "message", data: this.data.join("\n") });
      this.event = "";
      this.data = [];
      return;
    }
    if (line.startsWith(":")) return;
    const i = line.indexOf(":");
    const field = i === -1 ? line : line.slice(0, i);
    let value = i === -1 ? "" : line.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") this.data.push(value);
    // id and retry are not used.
  }
}

export type LiveHandlers = {
  /** A parsed event; `data` is already JSON-parsed. */
  onEvent: (event: string, data: unknown) => void;
  onUnauthorized: () => void;
  /** Connected (true) or dropped and waiting to retry (false). */
  onState?: (connected: boolean) => void;
};

const MAX_BACKOFF_MS = 30_000;

export function backoffMs(attempt: number, random = Math.random): number {
  const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(Math.min(MAX_BACKOFF_MS, base * (0.75 + 0.5 * random())));
}

export class LiveStream {
  private ctrl: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private running = false;
  private readonly handlers: LiveHandlers;

  constructor(handlers: LiveHandlers) {
    this.handlers = handlers;
  }

  get active(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ctrl?.abort();
    this.ctrl = null;
  }

  private retry(): void {
    if (!this.running) return;
    this.handlers.onState?.(false);
    const wait = backoffMs(this.attempt++);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, wait);
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    let res: Response;
    try {
      res = await fetch("/api/live", {
        headers: { accept: "text/event-stream", ...authHeaders() },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: ctrl.signal,
      });
    } catch {
      if (!ctrl.signal.aborted) this.retry();
      return;
    }
    if (res.status === 401) {
      this.stop();
      this.handlers.onUnauthorized();
      return;
    }
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => {});
      this.retry();
      return;
    }
    this.handlers.onState?.(true);
    const parser = new SseParser();
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.attempt = 0;
        for (const f of parser.push(dec.decode(value, { stream: true }))) this.dispatch(f);
      }
    } catch {
      // dropped, aborted or a frame too large: fall through to retry unless stopped
    }
    void reader.cancel().catch(() => {});
    if (!ctrl.signal.aborted) this.retry();
  }

  private dispatch(f: SseFrame): void {
    let data: unknown;
    try {
      data = JSON.parse(f.data);
    } catch {
      return;
    }
    try {
      this.handlers.onEvent(f.event, data);
    } catch {
      // A bad event must not kill the stream.
    }
  }
}
