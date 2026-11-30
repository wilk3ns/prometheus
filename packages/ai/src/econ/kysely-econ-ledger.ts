import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Kysely, type Transaction } from 'kysely';
import { usd6, type UsageRecord } from './economics.js';

/**
 * The ONE transaction-scoped econ port (T4 carry-in A4; ENG-T4 §0.3 5(b)). Every write to `econ.call_budget` and
 * `econ.ai_usage_ledger`, and every `econ.rate_card` read, goes through this class, whichever module makes it
 * (the ModelRouter via `KyselyEconomics`, intake voice / chat accounting, commerce). Each method takes the caller's
 * executor, so an econ write commits or rolls back together with the business transaction that caused it
 * (e.g. the voice reservation inside the SERIALIZABLE slot acquisition). No module writes `econ.*` directly.
 *
 * Invariants:
 *  - a budget row's `reserved_usd` never exceeds its `cap_usd` (conditional UPDATE + the table CHECK);
 *  - ledger rows are idempotent on `idempotency_key`;
 *  - `cost_basis` is `MEASURED` (metered spend) or `RESERVATION` (a reservation booked as spend because no
 *    measurement can ever arrive, B1); finance reconciliation and `AI_BUDGET_OVERSPEND` read MEASURED only.
 */
export type EconExecutor = Kysely<DB> | Transaction<DB>;

export interface BudgetOpening {
  readonly callKey: string;
  readonly route: string;
  readonly capUsd: number;
  /** Initial reservation (0 = open only). Must not exceed `capUsd`. */
  readonly reservedUsd: number;
}

export interface RateLookup {
  readonly provider: string;
  readonly modelOrSku: string;
  readonly unit: 'INPUT_1M_TOKENS' | 'OUTPUT_1M_TOKENS' | 'EMBED_1M_TOKENS' | 'VOICE_MINUTE';
}

export class EconLedger {
  constructor(private readonly ids: IdGen) {}

  /** Inserts the budget row if absent; `true` when THIS call created it (the idempotency gate of a first use). */
  async openBudgetIn(tx: EconExecutor, b: BudgetOpening): Promise<boolean> {
    const opened = await tx
      .insertInto('econ.call_budget')
      .values({
        call_key: b.callKey,
        route: b.route,
        cap_usd: usd6(b.capUsd),
        reserved_usd: usd6(b.reservedUsd),
      })
      .onConflict((oc) => oc.column('call_key').doNothing())
      .returning('call_key')
      .executeTakeFirst();
    return opened !== undefined;
  }

  /**
   * Atomically reserves `amountUsd` under `callKey` (row created with `capUsd` on first use); false over the cap.
   * `ceilingUsd` optionally lowers the cap for this reservation only (e.g. spend inherited from a tombstone).
   */
  async reserveIn(
    tx: EconExecutor,
    callKey: string,
    route: string,
    capUsd: number,
    amountUsd: number,
    ceilingUsd: number = capUsd,
  ): Promise<boolean> {
    if (ceilingUsd <= 0) return false;
    await this.openBudgetIn(tx, { callKey, route, capUsd, reservedUsd: 0 });
    const amount = usd6(amountUsd);
    // one conditional UPDATE: the row lock serialises concurrent reservations, the predicate refuses the cap
    const reserved = await tx
      .updateTable('econ.call_budget')
      .set({
        reserved_usd: sql`reserved_usd + ${amount}::numeric`,
        attempts_count: sql`LEAST(attempts_count + 1, 32767)`,
      })
      .where('call_key', '=', callKey)
      .where(sql<boolean>`reserved_usd + ${amount}::numeric <= LEAST(cap_usd, ${usd6(ceilingUsd)}::numeric)`)
      .returning('call_key')
      .executeTakeFirst();
    return reserved !== undefined;
  }

  /** Drops the whole open reservation of `callKey` (the metering step books the real spend). */
  async releaseIn(tx: EconExecutor, callKey: string): Promise<void> {
    await tx
      .updateTable('econ.call_budget')
      .set({ reserved_usd: '0' })
      .where('call_key', '=', callKey)
      .execute();
  }

  /**
   * Replaces a reservation by the metered cost. The row stays within its CHECK (reserved <= cap): spend beyond the
   * cap is RETURNED as `overCapUsd` (never silently absorbed); the ledger keeps the true cost.
   */
  async settleIn(
    tx: EconExecutor,
    callKey: string,
    reservedUsd: number,
    actualUsd: number,
  ): Promise<{ readonly overCapUsd: number }> {
    const reserved = usd6(reservedUsd);
    const actual = usd6(actualUsd);
    const { rows } = await sql<{ over_cap: string }>`
      WITH prev AS (
        SELECT call_key, reserved_usd, cap_usd FROM econ.call_budget WHERE call_key = ${callKey} FOR UPDATE
      )
      UPDATE econ.call_budget b
         SET reserved_usd = LEAST(prev.cap_usd, GREATEST(0, prev.reserved_usd - ${reserved}::numeric + ${actual}::numeric))
        FROM prev
       WHERE b.call_key = prev.call_key
   RETURNING GREATEST(0, prev.reserved_usd - ${reserved}::numeric + ${actual}::numeric - prev.cap_usd) AS over_cap`.execute(
      tx,
    );
    return { overCapUsd: Number(rows[0]?.over_cap ?? 0) };
  }

  /** The amount currently held on `callKey` (settled spend + open reservations); 0 when the row is absent. */
  async heldIn(tx: EconExecutor, callKey: string): Promise<number> {
    const row = await tx
      .selectFrom('econ.call_budget')
      .select('reserved_usd')
      .where('call_key', '=', callKey)
      .executeTakeFirst();
    return row === undefined ? 0 : Number(row.reserved_usd);
  }

  /** Appends usage rows; idempotent per `idempotencyKey` (a replayed step never double-counts). */
  async meterIn(tx: EconExecutor, rows: readonly UsageRecord[]): Promise<void> {
    if (rows.length === 0) return;
    await tx
      .insertInto('econ.ai_usage_ledger')
      .values(
        rows.map((u) => ({
          id: this.ids.next(),
          idempotency_key: u.idempotencyKey,
          call_key: u.callKey,
          subsystem: u.subsystem,
          route: u.route,
          provider: u.provider,
          family: u.family,
          model_or_sku: u.modelOrSku,
          prompt_id: u.promptId,
          prompt_version: u.promptVersion,
          prompt_hash: u.promptHash,
          input_tokens: u.inputTokens,
          output_tokens: u.outputTokens,
          estimated_cost_usd: usd6(u.estimatedCostUsd),
          latency_ms: Math.max(0, Math.round(u.latencyMs)),
          outcome: u.outcome,
          cost_basis: u.costBasis ?? 'MEASURED',
        })),
      )
      .onConflict((oc) => oc.column('idempotency_key').doNothing())
      .execute();
  }

  /** Total booked USD of one call key (both cost bases). */
  async callTotalIn(tx: EconExecutor, callKey: string): Promise<number> {
    const total = await tx
      .selectFrom('econ.ai_usage_ledger')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('estimated_cost_usd'), sql<string>`0`).as('total'))
      .where('call_key', '=', callKey)
      .executeTakeFirstOrThrow();
    return Number(total.total);
  }

  /** Latest valid `econ.rate_card` price. @throws when the rate is missing (fail closed: nothing is metered at 0). */
  async rateIn(tx: EconExecutor, q: RateLookup): Promise<number> {
    const r = await tx
      .selectFrom('econ.rate_card')
      .select('usd_per_unit')
      .where('provider', '=', q.provider)
      .where('model_or_sku', '=', q.modelOrSku)
      .where('unit', '=', q.unit)
      .where('valid_from', '<=', sql<string>`current_date`)
      .orderBy('valid_from', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (r === undefined)
      throw new Error(`econ.rate_card has no ${q.provider}/${q.modelOrSku} ${q.unit} rate`);
    return Number(r.usd_per_unit);
  }
}
