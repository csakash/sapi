/**
 * Runs output validation in worker threads with a time limit (ARI-42 OUT-1, AUTH-4).
 *
 * Client schemas can carry regular expressions, and some take exponential time on the wrong
 * input. Running them on the gateway's own thread would let one request stall every other
 * request and the kill switches with it. So checks run in a small pool of long-lived workers:
 *
 *   - one batch per request: the output check sends all of an answer's checks together (every
 *     tool call and the JSON answer), and the batch gets one time budget;
 *   - a batch that overruns gets its worker stopped (which stops the regex: checked on Bun
 *     1.3.14) and fails as "took too long"; the slot starts a fresh worker for the next batch;
 *   - when every worker is busy, the next free worker goes to the waiting client with the fewest
 *     batches running (then the one served longest ago), so one app's slow schemas can delay
 *     another app's checks by at most one budget;
 *   - a batch whose request is aborted (client gone, kill switch, timeout) is dropped from the
 *     queue, or its worker is stopped if it is running; its checks never run, or stop.
 */
import type { JsonSchema, Problem } from "./json-schema.ts";

export type Check = { schema: JsonSchema; value: unknown };

export type CheckOptions = {
  /** Fairness key: the client the request belongs to. */
  key?: string;
  /** The request's signal: aborting it drops the batch, or stops it if it is running. */
  signal?: AbortSignal;
};

type Job = {
  id: number;
  key: string;
  checks: Check[];
  resolve: (r: Array<Problem | null>) => void;
  reject: (e: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

type Slot = { worker: Worker; job: Job | null; timer?: ReturnType<typeof setTimeout> };

export const DEFAULT_CHECK_TIMEOUT_MS = 2000;
export const DEFAULT_CHECK_WORKERS = 4;

/**
 * The worker's entry point. A release binary embeds it as a second entry point
 * (`scripts/build-release.ts`), where Bun names it `.js`; from source it is the `.ts` file.
 */
const COMPILED = import.meta.url.startsWith("file:///$bunfs/");
const WORKER_URL = new URL(COMPILED ? "./output-check-worker.js" : "./output-check-worker.ts", import.meta.url).href;

const TOO_SLOW: Problem = { path: "$", message: "took too long to check against this schema" };
const UNCHECKED: Problem = { path: "$", message: "couldn't be checked" };

export type CheckerStats = {
  /** Batches handed to a worker. */
  started: number;
  /** Batches that overran their budget (their worker was stopped). */
  timedOut: number;
  /** Batches dropped or stopped because their request was aborted. */
  cancelled: number;
};

export class OutputChecker {
  private readonly slots: Slot[] = [];
  /** Waiting batches per client, and when each client was last served. */
  private readonly queues = new Map<string, Job[]>();
  private readonly lastServed = new Map<string, number>();
  private served = 0;
  private nextId = 1;
  private closed = false;
  readonly stats: CheckerStats = { started: 0, timedOut: 0, cancelled: 0 };

  constructor(
    private readonly timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
    private readonly maxWorkers = DEFAULT_CHECK_WORKERS,
  ) {}

  /** How many times a batch overran and its worker was stopped. */
  get restarts(): number {
    return this.stats.timedOut;
  }

  /**
   * Check values against schemas, as one batch with one time budget; one result per check, null
   * when the value fits. Rejects with the signal's reason if the request is aborted first.
   */
  check(checks: Check[], opts: CheckOptions = {}): Promise<Array<Problem | null>> {
    if (checks.length === 0) return Promise.resolve([]);
    if (this.closed) return Promise.resolve(checks.map(() => UNCHECKED));
    if (opts.signal?.aborted) return Promise.reject(opts.signal.reason);
    return new Promise((resolve, reject) => {
      const job: Job = { id: this.nextId++, key: opts.key ?? "", checks, resolve, reject };
      if (opts.signal) {
        job.signal = opts.signal;
        job.onAbort = () => this.cancel(job);
        opts.signal.addEventListener("abort", job.onAbort, { once: true });
      }
      const q = this.queues.get(job.key);
      if (q) q.push(job);
      else this.queues.set(job.key, [job]);
      this.pump();
    });
  }

  close(): void {
    this.closed = true;
    for (const slot of this.slots.splice(0)) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.worker.terminate();
      const job = slot.job;
      if (job) this.settle(job, () => job.resolve(job.checks.map(() => UNCHECKED)));
    }
    for (const q of this.queues.values())
      for (const j of q) this.settle(j, () => j.resolve(j.checks.map(() => UNCHECKED)));
    this.queues.clear();
  }

  /** Finish a batch once: stop listening for its abort, then resolve or reject it. */
  private settle(job: Job, fn: () => void): void {
    if (job.signal && job.onAbort) job.signal.removeEventListener("abort", job.onAbort);
    fn();
  }

  private cancel(job: Job): void {
    const reason = job.signal?.reason;
    const q = this.queues.get(job.key);
    const i = q?.indexOf(job) ?? -1;
    if (q && i >= 0) {
      q.splice(i, 1);
      if (q.length === 0) this.queues.delete(job.key);
      this.stats.cancelled++;
      job.reject(reason);
      return;
    }
    const slot = this.slots.find((s) => s.job === job);
    if (slot) {
      this.stats.cancelled++;
      this.retire(slot);
      job.reject(reason);
      this.pump();
    }
  }

  /** The next waiting batch: from the client with the fewest running, then the one served longest ago. */
  private nextJob(): Job | undefined {
    let best: string | undefined;
    let bestRunning = Number.POSITIVE_INFINITY;
    let bestServed = Number.POSITIVE_INFINITY;
    for (const key of this.queues.keys()) {
      const running = this.slots.filter((s) => s.job?.key === key).length;
      const served = this.lastServed.get(key) ?? -1;
      if (running < bestRunning || (running === bestRunning && served < bestServed)) {
        best = key;
        bestRunning = running;
        bestServed = served;
      }
    }
    if (best === undefined) return undefined;
    const q = this.queues.get(best)!;
    const job = q.shift()!;
    if (q.length === 0) this.queues.delete(best);
    this.lastServed.set(best, this.served++);
    return job;
  }

  /** Stop a slot's worker and free the slot; a new worker is started when it is needed. */
  private retire(slot: Slot): void {
    if (slot.timer) clearTimeout(slot.timer);
    slot.worker.terminate();
    const i = this.slots.indexOf(slot);
    if (i >= 0) this.slots.splice(i, 1);
  }

  private newSlot(): Slot {
    const worker = new Worker(WORKER_URL);
    // Bun's Worker has unref(): an idle checker never keeps the process alive.
    (worker as unknown as { unref?: () => void }).unref?.();
    const slot: Slot = { worker, job: null };
    worker.onmessage = (e: MessageEvent<{ id: number; results: Array<Problem | null> }>) => {
      const job = slot.job;
      if (!job || e.data.id !== job.id) return;
      if (slot.timer) clearTimeout(slot.timer);
      slot.job = null;
      this.settle(job, () => job.resolve(e.data.results));
      this.pump();
    };
    worker.onerror = () => {
      const job = slot.job;
      this.retire(slot);
      if (job) this.settle(job, () => job.resolve(job.checks.map(() => UNCHECKED)));
      this.pump();
    };
    this.slots.push(slot);
    return slot;
  }

  private pump(): void {
    while (!this.closed && this.queues.size > 0) {
      let slot = this.slots.find((s) => s.job === null);
      if (!slot) {
        if (this.slots.length >= this.maxWorkers) return;
        slot = this.newSlot();
      }
      const job = this.nextJob();
      if (!job) return;
      this.run(slot, job);
    }
  }

  private run(slot: Slot, job: Job): void {
    slot.job = job;
    this.stats.started++;
    slot.timer = setTimeout(() => {
      if (slot.job !== job) return;
      this.stats.timedOut++;
      this.retire(slot);
      this.settle(job, () => job.resolve(job.checks.map(() => TOO_SLOW)));
      this.pump();
    }, this.timeoutMs);
    slot.worker.postMessage({ id: job.id, checks: job.checks });
  }
}
