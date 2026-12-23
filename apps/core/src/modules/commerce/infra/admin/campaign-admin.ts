import { CampaignLabelKey, PricingCatalog } from '@prometheus/contracts';
import type { CampaignRefusal } from '@prometheus/contracts';
import { pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import {
  campaignWarnings,
  periodEnd,
  validateCampaign,
  type CampaignCandidate,
  type CampaignPolicyResult,
} from '../../domain/campaign-policy.js';
import type { MarginAssumptions } from '../../domain/margin.js';
import { lockPriceSetIn } from '../price-set-lock.js';
import {
  activeOptionCPrices,
  campaignRows,
  occupiedPeriods,
  scheduledOptionCLists,
  type CampaignRow,
} from './campaign-reads.js';

/**
 * The commerce side of the back-office campaigns (ENG-T8 ADR-S-T8-10, migration 0037): reads of `commerce.price_campaign`, the pure proof (`validateCampaign`: margin across every cart of 2..8
 * applications over the list in force and every scheduled one, window, overlap, lead, the copy gate) and the writes through the definers, which re-check role, state, lead times and the step-up
 * payload inside the database. Propose and approve take the decision lock FIRST and prove under it (A1 H-7). A violation or refusal is returned, never thrown.
 */
export interface CampaignAdminOptions {
  readonly now?: () => Date;
  /** True when the copy key exists (the generated copy pack carries az, ru and en for every key it has). */
  readonly hasCopy: (key: string) => boolean;
  /** The cost model of the margin proof; absent: the stated ENG-T4 assumption (`domain/margin.ts`). */
  readonly margin?: MarginAssumptions;
}

export interface CampaignTermsInput {
  readonly catalog: string;
  readonly percent: number;
  readonly startsAt: Date;
  readonly endsAt: Date | null;
  readonly seatCap: number | null;
}

const REFUSALS: ReadonlyArray<readonly [RegExp, CampaignRefusal]> = [
  [/CAMPAIGN_ID_CONFLICT|price_campaign_code_key/, 'ID_CONFLICT'],
  [/CAMPAIGN_STATE/, 'STATE'],
  [/CAMPAIGN_ROLE/, 'ROLE'],
  [/CAMPAIGN_SELF_APPROVAL_TOO_SOON/, 'SELF_APPROVAL_TOO_SOON'],
  [/CAMPAIGN_EFFECTIVE_TOO_SOON/, 'EFFECTIVE_TOO_SOON'],
  [/CAMPAIGN_OVERLAP|ex_pc_one_at_a_time/, 'OVERLAP'],
  [/CAMPAIGN_BETA_TERMS_FIXED|chk_pc_beta_label/, 'BETA_TERMS_FIXED'],
  [/CAMPAIGN_NOT_FOUND/, 'NOT_FOUND'],
];
/** The SQLSTATEs the definers, their guard and the constraints refuse with; anything else is a fault. */
const REFUSAL_STATES: ReadonlySet<string> = new Set(['42501', '22023', '23505', '23P01', '23514', 'P0002']);

const candidateOf = (c: CampaignTermsInput, labelKey?: CampaignLabelKey): CampaignCandidate => ({
  catalog: PricingCatalog.parse(c.catalog),
  percent: c.percent,
  startsAt: c.startsAt,
  endsAt: c.endsAt,
  seatCap: c.seatCap,
  ...(labelKey === undefined ? {} : { labelKey }),
});

const validationRecord = (v: CampaignPolicyResult) => ({
  violations: v.violations,
  warnings: v.warnings,
  worstMargin:
    v.worstMargin === null
      ? null
      : {
          bps: Number(v.worstMargin.bps),
          floorBps: Number(v.worstMargin.floorBps),
          basket: v.worstMargin.basket,
          scenario: v.worstMargin.scenario,
        },
});

export class KyselyCampaignAdmin {
  private readonly now: () => Date;
  private readonly hasCopy: (key: string) => boolean;
  private readonly margin: MarginAssumptions | undefined;

  constructor(options: CampaignAdminOptions) {
    this.margin = options.margin;
    this.now = options.now ?? (() => new Date());
    this.hasCopy = options.hasCopy;
  }

  async campaigns(tx: TxScope, limit: number) {
    const now = this.now();
    return (await campaignRows(tx, { limit })).map((r) => toRecord(r, now));
  }

  /** The form's proof: nothing is stored and no lock is taken (advisory; propose and approve prove again under the lock). */
  async validate(tx: TxScope, c: CampaignTermsInput) {
    return validationRecord(await this.prove(tx, candidateOf(c)));
  }

  async propose(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly id: string;
      readonly code: string;
      readonly labelKey: string;
      readonly reasonCode: string;
      readonly terms: CampaignTermsInput;
    },
  ) {
    await lockPriceSetIn(toKysely(tx));
    const t = input.terms;
    // a replay of a stored id is the definer's to answer (same terms: idempotent; other terms: conflict); it never inserts, so the proof has nothing to guard
    if ((await campaignRows(tx, { id: input.id })).length === 0) {
      const proof = await this.prove(tx, candidateOf(t, CampaignLabelKey.parse(input.labelKey)), input.id);
      if (proof.violations.length > 0)
        return { kind: 'VIOLATIONS' as const, validation: validationRecord(proof) };
      if (!proof.copyReady) return { kind: 'REFUSED' as const, refusal: 'STATE' as const };
    }
    return this.call(async () => {
      const { rows } = await sql<{ created: boolean }>`
        SELECT created FROM commerce.campaign_propose(${input.adminId}::uuid, ${input.id}::uuid, ${input.code}, ${input.labelKey}, ${t.catalog}, ${t.percent}::integer,
                                                      ${t.startsAt}::timestamptz, ${t.endsAt}::timestamptz, ${t.seatCap}::integer, ${input.reasonCode})`.execute(
        toKysely(tx),
      );
      return rows[0]?.created === true;
    });
  }

  withdraw(tx: TxScope, adminId: string, id: string) {
    return this.call(async () => {
      await sql`SELECT commerce.campaign_withdraw(${adminId}::uuid, ${id}::uuid)`.execute(toKysely(tx));
      return false;
    });
  }

  reject(tx: TxScope, adminId: string, challengeSha256: string, id: string) {
    return this.call(async () => {
      await sql`SELECT commerce.campaign_reject(${adminId}::uuid, ${challengeSha256}::bpchar, ${id}::uuid)`.execute(
        toKysely(tx),
      );
      return false;
    });
  }

  /**
   * The reserved Founding Beta label, the margin floor and the copy gate are proven again on the STORED row, under the decision lock: the price lists may have moved since the proposal, and a proposal written past the application
   * never passed the proof. Overlap and lead times are the definer's (it names them more precisely than the form's codes).
   */
  async approve(tx: TxScope, adminId: string, challengeSha256: string, id: string) {
    await lockPriceSetIn(toKysely(tx));
    const stored = (await campaignRows(tx, { id }))[0];
    if (stored?.status === 'PROPOSED' && stored.source === 'BACKOFFICE') {
      const proof = await this.prove(
        tx,
        candidateOf(
          {
            catalog: stored.catalog,
            percent: stored.pct,
            startsAt: stored.starts_at,
            endsAt: stored.ends_at,
            seatCap: stored.seat_cap,
          },
          CampaignLabelKey.parse(stored.label_key),
        ),
        id,
      );
      if (proof.violations.includes('BETA_TERMS_FIXED'))
        return { kind: 'REFUSED' as const, refusal: 'BETA_TERMS_FIXED' as const };
      if (proof.violations.includes('MARGIN_FLOOR'))
        return { kind: 'REFUSED' as const, refusal: 'MARGIN_FLOOR' as const };
      if (!proof.copyReady) return { kind: 'REFUSED' as const, refusal: 'STATE' as const };
    }
    return this.call(async () => {
      await sql`SELECT commerce.campaign_approve(${adminId}::uuid, ${challengeSha256}::bpchar, ${id}::uuid)`.execute(
        toKysely(tx),
      );
      return false;
    });
  }

  cancel(tx: TxScope, adminId: string, challengeSha256: string, id: string) {
    return this.call(async () => {
      await sql`SELECT commerce.campaign_cancel(${adminId}::uuid, ${challengeSha256}::bpchar, ${id}::uuid)`.execute(
        toKysely(tx),
      );
      return false;
    });
  }

  end(tx: TxScope, adminId: string, challengeSha256: string, id: string) {
    return this.call(async () => {
      await sql`SELECT commerce.campaign_end(${adminId}::uuid, ${challengeSha256}::bpchar, ${id}::uuid)`.execute(
        toKysely(tx),
      );
      return false;
    });
  }

  private async prove(tx: TxScope, candidate: CampaignCandidate, excludeId?: string) {
    return validateCampaign(candidate, {
      activePrices: await activeOptionCPrices(tx),
      scheduledPrices: await scheduledOptionCLists(tx),
      others: await occupiedPeriods(tx, excludeId),
      now: this.now(),
      copyKeys: this.hasCopy,
      ...(this.margin === undefined ? {} : { margin: this.margin }),
    });
  }

  /** An ordinary refusal of a definer is an answer; anything else (a lost step-up proof included, which the runner treats as the step-up refusal it is) propagates. */
  private async call(work: () => Promise<boolean>) {
    try {
      return { kind: 'OK' as const, created: await work() };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/CAMPAIGN_STEP_UP_MISSING/.test(message)) throw error;
      const state = pgErrorCode(error);
      for (const [pattern, refusal] of REFUSALS)
        if (pattern.test(message) && state !== undefined && REFUSAL_STATES.has(state))
          return { kind: 'REFUSED' as const, refusal };
      throw error;
    }
  }
}

function toRecord(r: CampaignRow, now: Date) {
  const end = periodEnd({ endsAt: r.ends_at, endedAt: r.ended_at });
  const phase =
    r.status === 'PROPOSED'
      ? ('PENDING_APPROVAL' as const)
      : r.status === 'ENDED'
        ? ('ENDED' as const)
        : r.status !== 'SCHEDULED'
          ? ('CLOSED' as const)
          : r.starts_at > now
            ? ('UPCOMING' as const)
            : end !== null && end <= now
              ? ('ENDED' as const)
              : ('ACTIVE' as const);
  return {
    id: r.id,
    code: r.code,
    labelKey: CampaignLabelKey.parse(r.label_key),
    catalog: PricingCatalog.parse(r.catalog),
    percent: r.pct,
    startsAt: r.starts_at.toISOString(),
    endsAt: r.ends_at === null ? null : r.ends_at.toISOString(),
    seatCap: r.seat_cap,
    seatsTaken: r.seats_taken,
    status: r.status,
    phase,
    source: r.source,
    reasonCode: r.reason_code,
    proposedByAdminId: r.proposed_by_admin_id,
    proposedAt: r.proposed_at.toISOString(),
    decidedByAdminId: r.decided_by_admin_id,
    decidedAt: r.decided_at === null ? null : r.decided_at.toISOString(),
    closedByAdminId: r.closed_by_admin_id,
    closedAt: r.closed_at === null ? null : r.closed_at.toISOString(),
    warnings: campaignWarnings({
      percent: r.pct,
      startsAt: r.starts_at,
      endsAt: r.ends_at,
      seatCap: r.seat_cap,
    }),
  };
}
