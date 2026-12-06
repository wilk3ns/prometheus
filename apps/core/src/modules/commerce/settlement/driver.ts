import { SemaphoreTimeoutError } from '../infra/commerce-runner.js';
import type { Claimed, ObligationQueue } from '../infra/obligation-store.js';
import type { SettlementHandlers } from './handlers.js';
import type { HandlerOutcome } from './outcome.js';

/**
 * The `COMMERCE_DRIVE` loop (ENG-T4 §4.1 item 1, §5): `workers` bounded workers per replica (default 4), `reserved`
 * of them (default 1) claiming only priority 1..2 (ORDER_PAID, DISPUTE) so a refund backlog can never starve a
 * payment (M-10). Claims use PostgreSQL `now()`; an in-flight attempt holds a flat 120 s lease, so a crashed worker's
 * obligation is retried within it. The L0 permit (one L0 transaction per process at a time) lives in the commerce
 * runner, not here: a worker only ever waits for it around its short transaction, never across vendor calls.
 */
export interface DriverOptions {
  readonly workers: number;
  readonly reserved: number;
  readonly tickMs: number;
  /** SIGTERM: how long `stop()` waits for in-flight attempts (<= 20 s). */
  readonly drainMs: number;
}

/** Consult-3 Q10: a driver-permit wait that timed out is back-pressure, not a failure: look again in 100-500 ms. */
const PERMIT_DEFER_MIN_MS = 100;
const PERMIT_DEFER_SPAN_MS = 400;

export const DEFAULT_DRIVER: DriverOptions = { workers: 4, reserved: 1, tickMs: 5000, drainMs: 20_000 };

export class SettlementDriver {
  private running = false;
  private readonly loops: Promise<void>[] = [];
  private readonly sleepers = new Set<() => void>();
  private permitDeferralCount = 0;

  constructor(
    private readonly queue: ObligationQueue,
    private readonly handlers: SettlementHandlers,
    private readonly log: (event: Record<string, unknown>) => void,
    private readonly options: DriverOptions = DEFAULT_DRIVER,
  ) {
    if (options.reserved >= options.workers) throw new RangeError('at least one general worker is required');
  }

  /** Metric counter: how many attempts were deferred because the driver L0 permit was not granted in time. */
  get permitDeferrals(): number {
    return this.permitDeferralCount;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    for (let i = 0; i < this.options.workers; i += 1) {
      this.loops.push(this.loop(i < this.options.reserved));
    }
  }

  /** Wakes idle workers now (after an enqueue that committed). */
  wake(): void {
    for (const w of [...this.sleepers]) w();
  }

  /** Graceful stop: no new claims; waits up to `drainMs` for in-flight attempts. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.options.drainMs);
      timer.unref();
    });
    await Promise.race([Promise.allSettled(this.loops).then(() => undefined), deadline]);
    clearTimeout(timer);
    this.loops.length = 0;
  }

  /** Processes every currently due obligation (priority order) on the calling task; returns how many ran. */
  async drainOnce(limit = 10_000): Promise<number> {
    let n = 0;
    for (; n < limit; n += 1) {
      const claimed = await this.queue.claim({ priorityOnly: false });
      if (claimed === undefined) break;
      await this.process(claimed);
    }
    return n;
  }

  /** The inline kick: claims and runs one specific obligation if it is due. True when it ran. */
  async kick(obligationId: string): Promise<boolean> {
    const claimed = await this.queue.claim({ priorityOnly: false, onlyId: obligationId });
    if (claimed === undefined) return false;
    await this.process(claimed);
    return true;
  }

  private async loop(priorityOnly: boolean): Promise<void> {
    while (this.running) {
      let claimed: Claimed | undefined;
      try {
        claimed = await this.queue.claim({ priorityOnly });
      } catch (error) {
        this.log({ event: 'COMMERCE_DRIVE_CLAIM_FAILED', severity: 'P1', error: errorName(error) });
      }
      if (claimed === undefined) {
        await this.idle();
        continue;
      }
      await this.process(claimed);
    }
  }

  private idle(): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.sleepers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.options.tickMs);
      timer.unref();
      this.sleepers.add(done);
    });
  }

  /** Runs one claimed obligation; a thrown error is a transient failure (T-REARM), never a lost obligation. */
  async process(claimed: Claimed): Promise<HandlerOutcome> {
    let outcome: HandlerOutcome;
    try {
      outcome = await this.handlers.handle(claimed);
    } catch (error) {
      if (error instanceof SemaphoreTimeoutError) {
        // not a failure: no consecutive_failures, no P2 event; the claim is released and retried shortly (jittered)
        this.permitDeferralCount += 1;
        outcome = {
          kind: 'RETIME',
          ms: PERMIT_DEFER_MIN_MS + Math.floor(Math.random() * PERMIT_DEFER_SPAN_MS),
        };
      } else {
        outcome = { kind: 'REARM', error: errorName(error) };
        this.log({
          event: 'OBLIGATION_ATTEMPT_FAILED',
          severity: 'P2',
          obligationId: claimed.ob.id,
          kind: claimed.ob.kind,
          error: errorName(error),
        });
      }
    }
    try {
      await this.apply(claimed, outcome);
    } catch (error) {
      // the lease expires within 120 s and the claim is retried: logged, never thrown into the worker loop
      this.log({
        event: 'OBLIGATION_OUTCOME_NOT_RECORDED',
        severity: 'P1',
        obligationId: claimed.ob.id,
        error: errorName(error),
      });
    }
    return outcome;
  }

  private async apply(claimed: Claimed, outcome: HandlerOutcome): Promise<void> {
    switch (outcome.kind) {
      case 'DONE':
      case 'FENCE_LOST':
        return;
      case 'REARM':
        await this.queue.rearm(claimed, outcome.error);
        return;
      case 'RETIME':
        await this.queue.retime(claimed, outcome.ms);
        return;
      case 'VENDOR_PENDING':
        await this.queue.vendorPending(claimed, outcome.pollMs, outcome.refundId);
        return;
    }
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}
