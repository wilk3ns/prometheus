import { pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { approxAzn, type PriceTable } from '../../domain/pricing.js';
import { validatePriceSet, worstMargin } from '../../domain/price-policy.js';
import { belowFloor, campaignWorstMargin, canServe, periodEnd } from '../../domain/campaign-policy.js';
import type { MarginAssumptions } from '../../domain/margin.js';
import { lockPriceSetIn } from '../price-set-lock.js';
import { activeOptionCPrices, campaignRows } from './campaign-reads.js';

/**
 * The commerce side of the back-office price lists (ADR-S-T7-23, migration 0028): reads of `commerce.price_set`, the pure proof (`validatePriceSet`: bounds, 25% step, margin
 * across every tier multiset) and the writes through the definers, which re-check the structural rules, the live role set, the step-up payload and four-eyes inside the
 * database. A proposal reaches its definer only after the domain proof passed; a violation is returned, never thrown (the form shows every one of them).
 */
type Catalog = 'BETA_PRE_VAT' | 'OPTION_C_VAT_INCLUSIVE';
type Status = 'PROPOSED' | 'SCHEDULED' | 'WITHDRAWN' | 'REJECTED' | 'CANCELLED';

interface SetRow {
  id: string;
  catalog: Catalog;
  t1: string;
  t2: string;
  t3: string;
  effective_from: Date;
  status: Status;
  source: 'SEED' | 'BACKOFFICE';
  reason_code: string;
  based_on_id: string | null;
  proposed_by_admin_id: string | null;
  proposed_at: Date;
  decided_by_admin_id: string | null;
  decided_at: Date | null;
  active: boolean;
}

type Refusal =
  | 'ID_CONFLICT'
  | 'SCHEDULE_CONFLICT'
  | 'STATE'
  | 'SELF_APPROVAL_TOO_SOON'
  | 'EFFECTIVE_TOO_SOON'
  | 'MAX_STEP_25'
  | 'ROLE';
const REFUSALS: ReadonlyArray<readonly [RegExp, Refusal]> = [
  [/PRICE_SET_ID_CONFLICT/, 'ID_CONFLICT'],
  [/uq_price_set_scheduled/, 'SCHEDULE_CONFLICT'],
  [/PRICE_SET_STATE/, 'STATE'],
  [/PRICE_SET_SELF_APPROVAL_TOO_SOON/, 'SELF_APPROVAL_TOO_SOON'],
  [/PRICE_SET_EFFECTIVE_TOO_SOON/, 'EFFECTIVE_TOO_SOON'],
  [/PRICE_SET_MAX_STEP_25/, 'MAX_STEP_25'],
  [/PRICE_ADMIN_ROLE/, 'ROLE'],
];

export interface PriceCandidateInput {
  readonly catalog: string;
  readonly t1EurCents: number;
  readonly t2EurCents: number;
  readonly t3EurCents: number;
  readonly effectiveFrom: Date;
}

export class KyselyPricingAdmin {
  constructor(
    private readonly now: () => Date = () => new Date(),
    /** The cost model of the margin proof on approval; absent: the stated ENG-T4 assumption. */
    private readonly margin?: MarginAssumptions,
  ) {}

  async sets(tx: TxScope, limit: number) {
    const { rows } = await sql<SetRow>`
      SELECT s.id, s.catalog, s.t1_eur_cents::text AS t1, s.t2_eur_cents::text AS t2, s.t3_eur_cents::text AS t3, s.effective_from, s.status, s.source, s.reason_code,
             s.based_on_id, s.proposed_by_admin_id, s.proposed_at, s.decided_by_admin_id, s.decided_at,
             (s.id = (SELECT a.id FROM commerce.active_price_set(s.catalog) a)) AS active
        FROM commerce.price_set s ORDER BY s.effective_from DESC, s.proposed_at DESC LIMIT ${limit}::integer`.execute(
      toKysely(tx),
    );
    return rows.map(toRecord);
  }

  async setById(tx: TxScope, id: string) {
    const { rows } = await sql<SetRow>`
      SELECT s.id, s.catalog, s.t1_eur_cents::text AS t1, s.t2_eur_cents::text AS t2, s.t3_eur_cents::text AS t3, s.effective_from, s.status, s.source, s.reason_code,
             s.based_on_id, s.proposed_by_admin_id, s.proposed_at, s.decided_by_admin_id, s.decided_at,
             (s.id = (SELECT a.id FROM commerce.active_price_set(s.catalog) a)) AS active
        FROM commerce.price_set s WHERE s.id = ${id}::uuid`.execute(toKysely(tx));
    const row = rows[0];
    return row === undefined ? undefined : toRecord(row);
  }

  async validate(tx: TxScope, c: PriceCandidateInput) {
    const active = await activeOptionCPrices(tx);
    const prices: PriceTable = {
      T1: BigInt(c.t1EurCents),
      T2: BigInt(c.t2EurCents),
      T3: BigInt(c.t3EurCents),
    };
    const v = validatePriceSet(
      {
        catalog: c.catalog === 'BETA_PRE_VAT' ? 'BETA_PRE_VAT' : 'OPTION_C_VAT_INCLUSIVE',
        prices,
        effectiveFrom: c.effectiveFrom,
      },
      { active, now: this.now() },
    );
    return {
      violations: v.violations,
      worstMargin:
        v.worstMargin === null
          ? null
          : {
              bps: Number(v.worstMargin.bps),
              floorBps: Number(v.worstMargin.floorBps),
              basket: v.worstMargin.basket,
              scenario: v.worstMargin.scenario,
            },
      deltaPct: v.deltaPct,
      approxAzn: {
        T1: Number(approxAzn(prices.T1)),
        T2: Number(approxAzn(prices.T2)),
        T3: Number(approxAzn(prices.T3)),
      },
    };
  }

  async propose(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly id: string;
      readonly reasonCode: string;
      readonly candidate: PriceCandidateInput;
    },
  ) {
    const validation = await this.validate(tx, input.candidate);
    if (validation.violations.length > 0) return { kind: 'VIOLATIONS' as const, validation };
    const c = input.candidate;
    return this.call(async () => {
      const { rows } = await sql<{ created: boolean }>`
        SELECT created FROM commerce.price_set_propose(${input.adminId}::uuid, ${input.id}::uuid, ${c.t1EurCents}::bigint, ${c.t2EurCents}::bigint, ${c.t3EurCents}::bigint,
                                                       ${c.effectiveFrom}::timestamptz, ${input.reasonCode})`.execute(
        toKysely(tx),
      );
      return rows[0]?.created === true;
    });
  }

  withdraw(tx: TxScope, adminId: string, id: string) {
    return this.call(async () => {
      await sql`SELECT commerce.price_set_withdraw(${adminId}::uuid, ${id}::uuid)`.execute(toKysely(tx));
      return false;
    });
  }

  reject(tx: TxScope, adminId: string, id: string) {
    return this.call(async () => {
      await sql`SELECT commerce.price_set_reject(${adminId}::uuid, ${id}::uuid)`.execute(toKysely(tx));
      return false;
    });
  }

  /**
   * The margin floor is proven again on the STORED row (R1b M-31): constants may have moved since the proposal, and a proposal written past the application (a compromised
   * ops-api process) never passed the proof at all. ENG-T8 F-24: it is proven alone AND under every proposed or scheduled campaign this list could ever price, under the decision lock the
   * campaign paths take (A1 H-7). A list below its floor is returned as a violation and never reaches the definer (so its step-up is not consumed).
   */
  async approve(tx: TxScope, adminId: string, challengeSha256: string, id: string) {
    await lockPriceSetIn(toKysely(tx));
    const stored = await this.setById(tx, id);
    if (stored?.status === 'PROPOSED' && stored.catalog === 'OPTION_C_VAT_INCLUSIVE') {
      const prices: PriceTable = {
        T1: BigInt(stored.t1EurCents),
        T2: BigInt(stored.t2EurCents),
        T3: BigInt(stored.t3EurCents),
      };
      if (
        belowFloor(worstMargin(prices, this.margin)) ||
        (await this.breaksACampaign(tx, prices, new Date(stored.effectiveFrom)))
      ) {
        const validation = await this.validate(tx, {
          catalog: stored.catalog,
          t1EurCents: stored.t1EurCents,
          t2EurCents: stored.t2EurCents,
          t3EurCents: stored.t3EurCents,
          effectiveFrom: new Date(stored.effectiveFrom),
        });
        return { kind: 'VIOLATIONS' as const, validation: { ...validation, violations: ['MARGIN_FLOOR'] } };
      }
    }
    return this.call(async () => {
      await sql`SELECT commerce.price_set_approve(${adminId}::uuid, ${challengeSha256}::bpchar, ${id}::uuid)`.execute(
        toKysely(tx),
      );
      return false;
    });
  }

  /**
   * True when a campaign that waits for approval or is scheduled would fall below the floor over this list. A proposal whose start has passed can no longer be approved, so it blocks nothing.
   */
  private async breaksACampaign(tx: TxScope, prices: PriceTable, effectiveFrom: Date): Promise<boolean> {
    const now = this.now();
    const percents = new Set(
      (await campaignRows(tx))
        .filter((c) => {
          if (c.catalog !== 'OPTION_C_VAT_INCLUSIVE') return false;
          if (c.status !== 'SCHEDULED' && !(c.status === 'PROPOSED' && c.starts_at > now)) return false;
          const end = periodEnd({ endsAt: c.ends_at, endedAt: c.ended_at });
          return (end === null || end > now) && canServe(effectiveFrom, end);
        })
        .map((c) => c.pct),
    );
    return [...percents].some((pct) => belowFloor(campaignWorstMargin(pct, [prices], this.margin)));
  }

  cancel(tx: TxScope, adminId: string, challengeSha256: string, id: string) {
    return this.call(async () => {
      await sql`SELECT commerce.price_set_cancel(${adminId}::uuid, ${challengeSha256}::bpchar, ${id}::uuid)`.execute(
        toKysely(tx),
      );
      return false;
    });
  }

  /**
   * The definers state their refusals as named exceptions; an ordinary refusal is an answer, anything else (including a lost step-up proof, which the runner treats as the
   * step-up refusal it is) propagates.
   */
  private async call(work: () => Promise<boolean>) {
    try {
      return { kind: 'OK' as const, created: await work() };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/PRICE_SET_STEP_UP_MISSING/.test(message)) throw error;
      for (const [pattern, refusal] of REFUSALS) {
        if (
          pattern.test(message) &&
          (pgErrorCode(error) === '42501' || pgErrorCode(error) === '22023' || pgErrorCode(error) === '23505')
        )
          return { kind: 'REFUSED' as const, refusal };
      }
      throw error;
    }
  }
}

function toRecord(r: SetRow) {
  return {
    id: r.id,
    catalog: r.catalog,
    t1EurCents: Number(r.t1),
    t2EurCents: Number(r.t2),
    t3EurCents: Number(r.t3),
    effectiveFrom: r.effective_from.toISOString(),
    status: r.status,
    source: r.source,
    reasonCode: r.reason_code,
    basedOnId: r.based_on_id,
    proposedByAdminId: r.proposed_by_admin_id,
    proposedAt: r.proposed_at.toISOString(),
    decidedByAdminId: r.decided_by_admin_id,
    decidedAt: r.decided_at === null ? null : r.decided_at.toISOString(),
    active: r.active === true,
  };
}
