/**
 * Runs output validation in a worker thread with a time limit (ARI-42 OUT-1, AUTH-4).
 *
 * Client schemas can carry regular expressions, and some take exponential time on the wrong
 * input. Running them on the gateway's own thread would let one request stall every other
 * request and the kill switches with it. So checks go to one long-lived worker, one batch at a
 * time; a batch that overruns its limit gets the worker stopped (which stops the regex: checked
 * on Bun 1.3) and fails as "took too long", and the next batch starts a fresh worker.
 */
import type { JsonSchema, Problem } from "./json-schema.ts";

export type Check = { schema: JsonSchema; value: unknown };

type Pending = {
  id: number;
  checks: Check[];
  resolve: (r: Array<Problem | null>) => void;
};

export const DEFAULT_CHECK_TIMEOUT_MS = 2000;

/**
 * The worker's entry point. A release binary embeds it as a second entry point
 * (`scripts/build-release.ts`), where Bun names it `.js`; from source it is the `.ts` file.
 */
const COMPILED = import.meta.url.startsWith("file:///$bunfs/");
const WORKER_URL = new URL(COMPILED ? "./output-check-worker.js" : "./output-check-worker.ts", import.meta.url).href;

const TOO_SLOW: Problem = { path: "$", message: "took too long to check against this schema" };

export class OutputChecker {
  private worker: Worker | null = null;
  private readonly queue: Pending[] = [];
  private current: { job: Pending; timer: ReturnType<typeof setTimeout> } | null = null;
  private nextId = 1;
  private closed = false;
  /** How many times a check overran and the worker was stopped (for tests and doctor). */
  restarts = 0;

  constructor(private readonly timeoutMs = DEFAULT_CHECK_TIMEOUT_MS) {}

  /** Check values against schemas; one result per check, null when the value fits. */
  check(checks: Check[]): Promise<Array<Problem | null>> {
    if (checks.length === 0) return Promise.resolve([]);
    if (this.closed) return Promise.resolve(checks.map(() => ({ path: "$", message: "couldn't be checked" })));
    return new Promise((resolve) => {
      this.queue.push({ id: this.nextId++, checks, resolve });
      this.pump();
    });
  }

  close(): void {
    this.closed = true;
    this.stopWorker();
    if (this.current) {
      clearTimeout(this.current.timer);
      this.current.job.resolve(this.current.job.checks.map(() => TOO_SLOW));
      this.current = null;
    }
    for (const j of this.queue.splice(0))
      j.resolve(j.checks.map(() => ({ path: "$", message: "couldn't be checked" })));
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(WORKER_URL);
    // Bun's Worker has unref(): an idle checker never keeps the process alive.
    (w as unknown as { unref?: () => void }).unref?.();
    w.onmessage = (e: MessageEvent<{ id: number; results: Array<Problem | null> }>) => {
      const cur = this.current;
      if (!cur || e.data.id !== cur.job.id) return;
      clearTimeout(cur.timer);
      this.current = null;
      cur.job.resolve(e.data.results);
      this.pump();
    };
    w.onerror = () => {
      const cur = this.current;
      this.stopWorker();
      if (cur) {
        clearTimeout(cur.timer);
        this.current = null;
        cur.job.resolve(cur.job.checks.map(() => ({ path: "$", message: "couldn't be checked" })));
      }
      this.pump();
    };
    this.worker = w;
    return w;
  }

  private stopWorker(): void {
    if (!this.worker) return;
    this.worker.terminate();
    this.worker = null;
  }

  private pump(): void {
    if (this.current || this.closed) return;
    const job = this.queue.shift();
    if (!job) return;
    const timer = setTimeout(() => {
      if (this.current?.job !== job) return;
      this.current = null;
      this.restarts++;
      this.stopWorker();
      job.resolve(job.checks.map(() => TOO_SLOW));
      this.pump();
    }, this.timeoutMs);
    this.current = { job, timer };
    this.ensureWorker().postMessage({ id: job.id, checks: job.checks });
  }
}
