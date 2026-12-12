import type { AiSubsystem, CallOutcome, RouteId } from '@prometheus/contracts';

/**
 * Cost control port of the ModelRouter (ENG-T2 §3.3): an atomic per-callKey USD reservation
 * (`econ.call_budget`) and an append-only usage ledger (`econ.ai_usage_ledger`).
 *
 * Invariant (proved by the concurrency property IT): for one callKey the reserved/settled total never exceeds
 * `cap_usd`, however many attempts, retries or parallel callers race. The reservation is a single
 * conditional UPDATE (`... WHERE reserved_usd + amount <= cap_usd`), so Postgres row locking serialises it.
 * The SQL lives once, in the transaction-scoped `EconLedger` (carry-in A4); `KyselyEconomics` binds it to a pool.
 */
export type LedgerFamily = 'openai-gpt' | 'google-gemini' | 'elevenlabs' | 'replay';

/** ENG-T4 §0.3 5(b): metered spend vs a reservation booked as spend (no measurement can ever arrive). */
export type CostBasis = 'MEASURED' | 'RESERVATION';

export interface UsageRecord {
  readonly idempotencyKey: string;
  readonly callKey: string | null;
  readonly subsystem: AiSubsystem;
  /** A ModelRouter route id, or a non-model route such as `VOICE.post_call`. */
  readonly route: RouteId | 'VOICE.post_call';
  readonly provider: string;
  readonly family: LedgerFamily;
  readonly modelOrSku: string;
  readonly promptId: string;
  readonly promptVersion: string;
  readonly promptHash: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedCostUsd: number;
  readonly latencyMs: number;
  readonly outcome: CallOutcome;
  /** Defaults to `MEASURED`. */
  readonly costBasis?: CostBasis;
}

/** USD per 1M tokens of one SKU of one endpoint (an `econ.rate_card` row pair). */
export interface LegPrice {
  readonly inputUsdPer1M: number;
  readonly outputUsdPer1M: number;
}

export interface EconomicsPort {
  /** Atomically reserves `amountUsd` under `callKey` (created with `capUsd` on first use). */
  reserve(callKey: string, route: RouteId, capUsd: number, amountUsd: number): Promise<boolean>;
  /**
   * Replaces a reservation by the metered cost. The budget row stays within its CHECK (reserved <= cap), so
   * spend beyond the cap is RETURNED as `overCapUsd` (never silently absorbed); the ledger keeps the true cost.
   */
  settle(callKey: string, reservedUsd: number, actualUsd: number): Promise<{ readonly overCapUsd: number }>;
  /** Appends one ledger row; idempotent on `idempotencyKey` (a replayed workflow step never double-counts). */
  record(usage: UsageRecord): Promise<void>;
}

/** Formats a USD amount for `numeric(10,6)` columns without float drift. */
export function usd6(amount: number): string {
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError(`invalid USD amount ${amount}`);
  return (Math.ceil(amount * 1_000_000) / 1_000_000).toFixed(6);
}
