import type { RouteId } from '@prometheus/contracts';
import type { EconomicsPort, UsageRecord } from './economics.js';

/**
 * In-memory EconomicsPort with the same cap semantics as the Postgres implementation: for replayed calls (tests, the offline evals),
 * which spend nothing. A live call is always metered by `KyselyEconomics`.
 */
export class MemoryEconomics implements EconomicsPort {
  readonly budgets = new Map<string, { cap: number; reserved: number; attempts: number }>();
  readonly ledger: UsageRecord[] = [];

  reserve(callKey: string, _route: RouteId, capUsd: number, amountUsd: number): Promise<boolean> {
    const b = this.budgets.get(callKey) ?? { cap: capUsd, reserved: 0, attempts: 0 };
    this.budgets.set(callKey, b);
    if (b.reserved + amountUsd > b.cap + 1e-12) return Promise.resolve(false);
    b.reserved += amountUsd;
    b.attempts += 1;
    return Promise.resolve(true);
  }

  settle(callKey: string, reservedUsd: number, actualUsd: number): Promise<{ overCapUsd: number }> {
    const b = this.budgets.get(callKey);
    if (!b) return Promise.resolve({ overCapUsd: 0 });
    const total = Math.max(0, b.reserved - reservedUsd + actualUsd);
    b.reserved = Math.min(b.cap, total);
    return Promise.resolve({ overCapUsd: Math.max(0, total - b.cap) });
  }

  record(usage: UsageRecord): Promise<void> {
    if (!this.ledger.some((u) => u.idempotencyKey === usage.idempotencyKey)) this.ledger.push(usage);
    return Promise.resolve();
  }
}
