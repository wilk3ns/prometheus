import { ApiError } from '@prometheus/contracts';
import { DbBusyError, DbSessionLostError, pgErrorCode, runTx, type Database, type DB } from '@prometheus/db';
import type { RateLimitPort } from '@prometheus/infra-ports';
import type { Transaction } from 'kysely';
import { LockSetChanged } from './lock-set.js';

/**
 * The only way commerce code opens an L0 transaction (ENG-T4 §4.1, consult items 1, 5, 6). Three entry points, one
 * `runTx('COMMERCE')` underneath, so the prelude and the L0 acquisition cannot differ between callers:
 *
 *  - `http`   : F-8 bounded FIFO semaphore (8 active / 32 queued / 2.5 s wait -> 503 Retry-After 3), the M-5 per-applicant
 *               lock-miss cooldown, and F-2: a lock miss or deadlock AFTER L0 rolls back immediately, sleeps 150-300 ms
 *               outside the transaction and the semaphore, retries once, then 503.
 *  - `driver` : a priority permit (default 1 per process) taken only around the transaction (never across vendor
 *               calls). A busy database is not retried here: the worker re-arms the obligation (T-REARM).
 *  - `workflow`: a durable workflow step (WF-02 -> Scenario A entry): its own small gate (2 permits, queue 64, 3 s), so
 *               workflow fan-out can neither starve HTTP nor the settlement driver; busy / lost-session / queue-timeout
 *               errors are raised untouched and the durable step retries them with exponential backoff.
 *  - `ops`    : the ops CLI ONLY (own process, no semaphore, no permit); `src` never calls it from a service
 *               (`commerce-runner-lanes.test.ts` greps for it).
 *
 * Units of work must be idempotent (CAS / dedupe): a retry or a COMMIT with an unknown outcome re-runs them.
 */
export type Trx = Transaction<DB>;

export const HTTP_SEMAPHORE = { maxActive: 8, maxQueue: 32, queueTimeoutMs: 2500 } as const;
export const COOLDOWN_MS = 3000;
/** The workflow lane (TECH_CONSULT-11 Q2): durable steps that need L0 take one of these few permits, never an HTTP or driver one. */
export const WORKFLOW_LANE = { permits: 2, maxQueue: 64, queueTimeoutMs: 3000 } as const;
/**
 * The reserved lane (M-A acceptance, CANCEL_INTENT): its own small gate, so a full F-8 HTTP queue can never keep a
 * PaymentIntent that must not stay payable from being recorded. Few permits (it only carries tiny enqueues), a longer
 * wait than HTTP, and a bounded number of attempts.
 */
export const RESERVED_LANE = { permits: 2, maxQueue: 16, queueTimeoutMs: 5000, attempts: 3 } as const;
const RETRY_AFTER_SECONDS = 3;

export type RunnerLog = (event: Record<string, unknown>) => void;

export class SemaphoreTimeoutError extends Error {
  override readonly name = 'SemaphoreTimeoutError';
}

interface Waiter {
  readonly priority: number;
  readonly seq: number;
  readonly grant: () => void;
  readonly timer: NodeJS.Timeout;
}

/** Counting semaphore granting waiters in (priority, arrival) order; FIFO when every priority is equal. */
export class PrioritySemaphore {
  private active = 0;
  private seq = 0;
  private readonly waiters: Waiter[] = [];

  constructor(
    private readonly permits: number,
    private readonly maxQueue: number,
    private readonly waitMs: number,
  ) {}

  /** Waiters currently queued (observability and tests). */
  get queued(): number {
    return this.waiters.length;
  }

  async run<T>(priority: number, work: () => Promise<T>): Promise<T> {
    await this.acquire(priority);
    try {
      return await work();
    } finally {
      this.release();
    }
  }

  private acquire(priority: number): Promise<void> {
    if (this.active < this.permits) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.maxQueue)
      return Promise.reject(new SemaphoreTimeoutError('semaphore queue full'));
    return new Promise<void>((resolve, reject) => {
      const seq = (this.seq += 1);
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.seq === seq);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new SemaphoreTimeoutError('semaphore wait timed out'));
      }, this.waitMs);
      timer.unref();
      this.waiters.push({ priority, seq, grant: resolve, timer });
    });
  }

  private release(): void {
    let best = -1;
    for (const [i, w] of this.waiters.entries()) {
      const b = this.waiters[best];
      if (b === undefined || w.priority < b.priority || (w.priority === b.priority && w.seq < b.seq))
        best = i;
    }
    const next = best >= 0 ? this.waiters.splice(best, 1)[0] : undefined;
    if (next === undefined) {
      this.active -= 1;
      return;
    }
    clearTimeout(next.timer);
    next.grant(); // the permit passes to the waiter: `active` stays unchanged
  }
}

export interface CommerceRunnerOptions {
  readonly driverPermits: number;
  /** Test hook: replaces the 150-300 ms jitter sleep. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

const unavailable = (detail: string): ApiError =>
  new ApiError('SERVICE_UNAVAILABLE', detail, { retryAfterSeconds: RETRY_AFTER_SECONDS });

export class CommerceRunner {
  private readonly httpGate = new PrioritySemaphore(
    HTTP_SEMAPHORE.maxActive,
    HTTP_SEMAPHORE.maxQueue,
    HTTP_SEMAPHORE.queueTimeoutMs,
  );
  private readonly driverGate: PrioritySemaphore;
  private readonly reservedGate = new PrioritySemaphore(
    RESERVED_LANE.permits,
    RESERVED_LANE.maxQueue,
    RESERVED_LANE.queueTimeoutMs,
  );
  private readonly workflowGate = new PrioritySemaphore(
    WORKFLOW_LANE.permits,
    WORKFLOW_LANE.maxQueue,
    WORKFLOW_LANE.queueTimeoutMs,
  );
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(
    private readonly db: Database,
    private readonly cooldown: Pick<RateLimitPort, 'startCooldown' | 'cooldownActive'> | undefined,
    private readonly log: RunnerLog,
    options: CommerceRunnerOptions,
  ) {
    // wait capped at 3 s: past that the worker does a short T-REARM instead of queueing behind HTTP forever
    this.driverGate = new PrioritySemaphore(options.driverPermits, 64, 3000);
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.random = options.random ?? Math.random;
  }

  /** The driver-side gate (exposed so a test can hold the single permit and assert queue order). */
  get driverQueue(): PrioritySemaphore {
    return this.driverGate;
  }

  private async cooldownActive(applicantId: string | undefined): Promise<boolean> {
    if (applicantId === undefined || this.cooldown === undefined) return false;
    try {
      return await this.cooldown.cooldownActive(`l0cool:${applicantId}`);
    } catch {
      this.log({ event: 'COOLDOWN_STORE_DOWN', severity: 'P1' });
      return false; // a cooldown that cannot be read must not block payments; F-8 still bounds the load
    }
  }

  private async startCooldown(applicantId: string | undefined): Promise<void> {
    if (applicantId === undefined || this.cooldown === undefined) return;
    try {
      await this.cooldown.startCooldown(`l0cool:${applicantId}`, COOLDOWN_MS);
    } catch {
      this.log({ event: 'COOLDOWN_STORE_DOWN', severity: 'P1' });
    }
  }

  /** HTTP entry. `applicantId` enables the M-5 cooldown (omit it only for requests with no applicant yet). */
  async http<T>(applicantId: string | undefined, work: (trx: Trx) => Promise<T>): Promise<T> {
    if (await this.cooldownActive(applicantId)) throw unavailable('L0 cooldown');
    let cooled = false;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.httpGate.run(0, () => runTx(this.db, 'COMMERCE', work));
      } catch (error) {
        const mapped = this.mapHttp(error);
        // H6: a changed lock set cannot happen under L0; if it ever does the whole unit of work re-runs, at most twice
        const retries = error instanceof LockSetChanged ? 2 : 1;
        if (mapped.retry && attempt <= retries) {
          if (error instanceof LockSetChanged) {
            this.log({ event: 'LOCK_SET_CHANGED', severity: 'P1', attempt });
          } else if (!cooled) {
            cooled = true;
            await this.startCooldown(applicantId);
          }
          await this.sleep(150 + Math.floor(this.random() * 150));
          continue;
        }
        throw mapped.error;
      }
    }
  }

  /**
   * Reserved lane for tiny, must-not-be-lost enqueues made on an HTTP request path (a CANCEL_INTENT for an intent that
   * could not be attached). Same prelude and L0 as everything else, but it bypasses the F-8 HTTP gate and the M-5
   * cooldown, and retries a busy database / queue wait up to {@link RESERVED_LANE}.attempts times with a jittered
   * sleep OUTSIDE the transaction and the gate. The work must be idempotent (dedupe key).
   */
  async reserved<T>(work: (trx: Trx) => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 1; attempt <= RESERVED_LANE.attempts; attempt += 1) {
      try {
        return await this.reservedGate.run(0, () => runTx(this.db, 'COMMERCE', work));
      } catch (error) {
        const transient =
          error instanceof SemaphoreTimeoutError ||
          error instanceof DbBusyError ||
          error instanceof DbSessionLostError;
        if (!transient) throw error;
        last = error;
        if (attempt < RESERVED_LANE.attempts) await this.sleep(150 + Math.floor(this.random() * 150));
      }
    }
    throw this.mapHttp(last).error;
  }

  private mapHttp(error: unknown): { readonly error: unknown; readonly retry: boolean } {
    if (error instanceof LockSetChanged)
      return {
        error: new ApiError('STATE_CONFLICT', 'the lock set of the request changed; retry'),
        retry: true,
      };
    if (error instanceof SemaphoreTimeoutError)
      return { error: unavailable('commerce queue full'), retry: false };
    if (error instanceof DbBusyError) {
      switch (error.failure) {
        case 'LOCK_TIMEOUT_L0':
          return { error: unavailable('waited for the commerce lock'), retry: false };
        case 'STATEMENT_TIMEOUT':
          this.log({ event: 'DB_STATEMENT_TIMEOUT', severity: 'P1' });
          return { error: unavailable('statement timeout'), retry: false };
        case 'SERIALIZATION':
          this.log({ event: 'DB_UNEXPECTED_SERIALIZATION_FAILURE', severity: 'P1' });
          return { error: unavailable('serialization'), retry: true };
        case 'LOCK_TIMEOUT':
        case 'DEADLOCK':
          return { error: unavailable('lock contention'), retry: true };
      }
    }
    if (error instanceof DbSessionLostError) {
      this.log({ event: 'DB_SESSION_LOST', severity: 'P1', class: error.code ?? 'unknown' });
      return { error: unavailable('database session lost'), retry: false };
    }
    if (pgErrorCode(error) === '23505') {
      // two requests raced for the same credit head / link / order: the loser retries, never a 500 (M-1)
      return {
        error: new ApiError('STATE_CONFLICT', 'a concurrent request changed the same order or credit; retry'),
        retry: false,
      };
    }
    return { error, retry: false };
  }

  /**
   * Driver entry. Raises `DbBusyError` / `DbSessionLostError` / `SemaphoreTimeoutError` untouched: the caller
   * (a settlement worker) decides T-REARM. `priority` is the obligation kind priority (ORDER_PAID first).
   */
  driver<T>(priority: number, work: (trx: Trx) => Promise<T>): Promise<T> {
    return this.driverGate.run(priority, () => runTx(this.db, 'COMMERCE', work));
  }

  /** The workflow gate (exposed so a test can bound and inspect it). */
  get workflowQueue(): PrioritySemaphore {
    return this.workflowGate;
  }

  /**
   * Durable-workflow entry (WF-02 -> Scenario A): same `runTx('COMMERCE')` prelude and L0 as every other lane, behind
   * its own {@link WORKFLOW_LANE} gate. `DbBusyError` / `DbSessionLostError` / `SemaphoreTimeoutError` are rethrown
   * untouched: the workflow step retries (>= 3, exponential backoff), no jitter loop here.
   */
  workflow<T>(work: (trx: Trx) => Promise<T>): Promise<T> {
    return this.workflowGate.run(0, () => runTx(this.db, 'COMMERCE', work));
  }

  /** Ops CLI entry: no semaphore, no permit, the same prelude and L0. */
  ops<T>(work: (trx: Trx) => Promise<T>): Promise<T> {
    return runTx(this.db, 'COMMERCE', work);
  }
}
