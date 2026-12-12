/**
 * Data-driven timers (`apps.due_timer`) and the WF-21 sweep (ENG-T4 §5). A timer is a row; the 60 s sweep (and the
 * deterministic `runDueTimersNow(asOfUtc)` used by time-travel ITs) claims due rows of the kinds it has handlers
 * for with FOR UPDATE SKIP LOCKED, dispatches each to its handler, and marks it fired. Handlers must be idempotent:
 * they start durable workflows under deterministic ids, so a crash between dispatch and `fired_at` only
 * re-dispatches into the same workflow.
 *
 * Liveness (review M-6): a failed dispatch counts an attempt and moves the timer's `run_at` forward with exponential
 * backoff, so a failing timer never re-occupies the next sweep's batch ahead of timers that can fire; after
 * `maxAttempts` it is dead-lettered (cancelled, P1 `DUE_TIMER_DEAD_LETTER`). Attempt state lives in `payload_json`
 * (`_attempts`, `_first_run_at`, `_dead_letter`): no DDL.
 */
import { APPLICATION_TIMER_LIVE } from '../domain/timer-liveness.js';

/** Every kind `apps.due_timer_kind_check` admits (an IT compares this list with the constraint, so a migration cannot add one silently). */
export const TIMER_KINDS = [
  'COMMERCE_DRIVE',
  'ORDER_PAYMENT_WINDOW',
  'PARENT_LINK_EXPIRY',
  'REWARD_VEST_72H',
  'SCENARIO_A_REMINDER_48H',
  'CREDIT_EXPIRY',
  'DISPUTE_REVIEW_20H',
  'PORTAL_CHECK_7D',
  'DEADLINE_14D',
  'DEADLINE_72H',
  'APP_DEADLINE',
  'BLUEPRINT_CONSOLIDATE_3M',
  'VOICE_SESSION_TIMEOUT',
  'SCENARIO_A_AUTO_RESOLVE_14D',
  'VAULT_PURGE_WARNING_7D',
  'VAULT_PURGE_DUE',
  'BLUEPRINT_COLD_ESCALATE',
  'HANDOVER_EXPORT_EXPIRE',
] as const;
export type TimerKind = (typeof TIMER_KINDS)[number];

export interface DueTimer {
  readonly id: string;
  readonly kind: TimerKind;
  readonly dedupeKey: string;
  readonly targetId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly runAt: Date;
  /** Failed dispatches so far. */
  readonly attempts: number;
}

export interface NewTimer {
  readonly kind: TimerKind;
  /** Unique business key (`order-window:<order>:<n>`): scheduling the same timer twice is a no-op. */
  readonly dedupeKey: string;
  readonly targetId: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly runAt: Date;
}

export type TimerHandler = (timer: DueTimer) => Promise<void>;

export interface DueTimerStore {
  /** Claims up to `limit` due, unfired, uncancelled timers of `kinds` (stale claims older than 5 min reclaimable). */
  claimDue(asOfUtc: Date, limit: number, kinds: readonly TimerKind[]): Promise<DueTimer[]>;
  /**
   * Cancels a claimed timer whose application is no longer in one of `liveStatuses` (or is gone) and marks it suppressed; `true`
   * when it was suppressed (the handler must not run).
   */
  suppressIfStale(timerId: string, liveStatuses: readonly string[]): Promise<boolean>;
  markFired(id: string): Promise<void>;
  /** Counts a failed dispatch: releases the claim and moves `run_at` to `nextRunAt`, or dead-letters the timer. */
  recordFailure(id: string, attempts: number, nextRunAt: Date, deadLetter: boolean): Promise<void>;
}

export interface SweepOutcome {
  readonly claimed: number;
  readonly fired: number;
  readonly failed: number;
  readonly deadLettered: number;
}

export interface TimerRetryPolicy {
  readonly batchSize: number;
  readonly maxAttempts: number;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  /** Dispatches in flight at once, and how long the sweep waits for one (the durable run itself continues). */
  readonly concurrency: number;
  readonly dispatchDeadlineMs: number;
}

export const DEFAULT_TIMER_RETRY: TimerRetryPolicy = {
  batchSize: 100,
  maxAttempts: 8,
  baseBackoffMs: 60_000,
  maxBackoffMs: 6 * 3_600_000,
  concurrency: 8,
  dispatchDeadlineMs: 15_000,
};

/** Backoff after the `attempts`-th failure: base * 2^(attempts-1), capped. */
export function timerBackoffMs(attempts: number, p: TimerRetryPolicy): number {
  return Math.min(p.maxBackoffMs, p.baseBackoffMs * 2 ** Math.max(0, attempts - 1));
}

class TimerDeadlineError extends Error {
  override readonly name = 'TimerDeadlineError';
}

/** A slow dispatch counts as a failed attempt: its retry joins the same durable run instead of holding the sweep. */
async function withDeadline(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimerDeadlineError('dispatch deadline')), ms);
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export class DueTimerRunner {
  private readonly handlers: Partial<Record<TimerKind, TimerHandler>>;

  constructor(
    private readonly store: DueTimerStore,
    handlers: Readonly<Partial<Record<TimerKind, TimerHandler>>>,
    private readonly log: (event: Record<string, unknown>) => void,
    private readonly policy: TimerRetryPolicy = DEFAULT_TIMER_RETRY,
  ) {
    this.handlers = { ...handlers };
  }

  /**
   * Adds the handlers of modules that are composed AFTER the runner (voice, vault, msg). A kind with no handler is never claimed, so it
   * cannot fill a batch either; a kind owned twice is a composition bug and fails loudly at boot.
   */
  register(more: Readonly<Partial<Record<TimerKind, TimerHandler>>>): void {
    for (const [kind, handler] of Object.entries(more) as [TimerKind, TimerHandler][]) {
      if (this.handlers[kind] !== undefined) throw new Error(`timer kind ${kind} already has a handler`);
      this.handlers[kind] = handler;
    }
  }

  private get kinds(): readonly TimerKind[] {
    return Object.keys(this.handlers) as TimerKind[];
  }

  /** WF-21: one sweep as of `asOfUtc` (the 60 s runner passes the wall clock). */
  async runDueTimersNow(asOfUtc: Date): Promise<SweepOutcome> {
    if (this.kinds.length === 0) return { claimed: 0, fired: 0, failed: 0, deadLettered: 0 };
    const due = await this.store.claimDue(asOfUtc, this.policy.batchSize, this.kinds);
    let fired = 0;
    let failed = 0;
    let deadLettered = 0;
    const queue = [...due];
    const dispatch = async (timer: DueTimer): Promise<void> => {
      const handler = this.handlers[timer.kind];
      const live = APPLICATION_TIMER_LIVE[timer.kind];
      if (live !== undefined && (await this.store.suppressIfStale(timer.id, live))) {
        this.log({
          event: 'DUE_TIMER_SUPPRESSED_STALE',
          severity: 'P3',
          kind: timer.kind,
          timerId: timer.id,
        });
        return;
      }
      try {
        if (handler === undefined) throw new Error(`no handler for ${timer.kind}`);
        await withDeadline(handler(timer), this.policy.dispatchDeadlineMs);
        await this.store.markFired(timer.id);
        fired += 1;
      } catch (error) {
        failed += 1;
        const attempts = timer.attempts + 1;
        const dead = attempts >= this.policy.maxAttempts;
        await this.store.recordFailure(
          timer.id,
          attempts,
          new Date(asOfUtc.getTime() + timerBackoffMs(attempts, this.policy)),
          dead,
        );
        const fields = {
          kind: timer.kind,
          timerId: timer.id,
          attempts,
          error: error instanceof Error ? error.name : 'unknown',
        };
        if (dead) {
          deadLettered += 1;
          this.log({ event: 'DUE_TIMER_DEAD_LETTER', severity: 'P1', ...fields });
        } else {
          this.log({ event: 'DUE_TIMER_DISPATCH_FAILED', severity: 'P2', ...fields });
        }
      }
    };
    const worker = async (): Promise<void> => {
      for (let t = queue.shift(); t !== undefined; t = queue.shift()) await dispatch(t);
    };
    await Promise.all(Array.from({ length: this.policy.concurrency }, worker));
    return { claimed: due.length, fired, failed, deadLettered };
  }
}
