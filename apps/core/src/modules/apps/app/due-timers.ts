/**
 * Data-driven timers (`apps.due_timer`) and the WF-21 sweep (ENG-T4 §5). A timer is a row; the 60 s sweep (and the
 * deterministic `runDueTimersNow(asOfUtc)` used by time-travel ITs) claims due rows with FOR UPDATE SKIP LOCKED,
 * dispatches each to the handler registered for its kind, and marks it fired. Handlers must be idempotent: they
 * start durable workflows under deterministic ids, so a crash between dispatch and `fired_at` only re-dispatches
 * into the same workflow. A failed dispatch releases the claim; the row is retried on the next sweep.
 */
export type TimerKind =
  | 'ORDER_PAYMENT_WINDOW'
  | 'PARENT_LINK_EXPIRY'
  | 'REWARD_VEST_72H'
  | 'SCENARIO_A_REMINDER_48H'
  | 'CREDIT_EXPIRY'
  | 'DISPUTE_REVIEW_20H'
  | 'PORTAL_CHECK_7D'
  | 'DEADLINE_14D'
  | 'DEADLINE_72H'
  | 'APP_DEADLINE';

export interface DueTimer {
  readonly id: string;
  readonly kind: TimerKind;
  readonly dedupeKey: string;
  readonly targetId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly runAt: Date;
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
  /** Claims up to `limit` due, unfired, uncancelled timers (stale claims older than 5 min are reclaimable). */
  claimDue(asOfUtc: Date, limit: number): Promise<DueTimer[]>;
  markFired(id: string): Promise<void>;
  releaseClaim(id: string): Promise<void>;
}

export interface SweepOutcome {
  readonly claimed: number;
  readonly fired: number;
  readonly failed: number;
  readonly unhandled: number;
}

export class DueTimerRunner {
  constructor(
    private readonly store: DueTimerStore,
    private readonly handlers: Readonly<Partial<Record<TimerKind, TimerHandler>>>,
    private readonly log: (event: Record<string, unknown>) => void,
    private readonly batchSize = 100,
  ) {}

  /** WF-21: one sweep as of `asOfUtc` (the 60 s runner passes the wall clock). */
  async runDueTimersNow(asOfUtc: Date): Promise<SweepOutcome> {
    const due = await this.store.claimDue(asOfUtc, this.batchSize);
    let fired = 0;
    let failed = 0;
    let unhandled = 0;
    for (const timer of due) {
      const handler = this.handlers[timer.kind];
      if (handler === undefined) {
        // kinds owned by later tranches stay claimed-free and unfired until their handler exists
        unhandled += 1;
        await this.store.releaseClaim(timer.id);
        continue;
      }
      try {
        await handler(timer);
        await this.store.markFired(timer.id);
        fired += 1;
      } catch (error) {
        failed += 1;
        await this.store.releaseClaim(timer.id);
        this.log({
          event: 'DUE_TIMER_DISPATCH_FAILED',
          severity: 'P2',
          kind: timer.kind,
          timerId: timer.id,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    return { claimed: due.length, fired, failed, unhandled };
  }
}
