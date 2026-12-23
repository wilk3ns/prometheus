import type { CartItem } from '@prometheus/contracts';
import type { DB } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { Transaction } from 'kysely';
import { insertApplicationsIn, closeApplicationForSwapIn, readProfileSnapshotIn } from '../../apps/index.js';
import type { SwapOutcome, SwapStore } from '../app/ports.js';
import type { CatalogEntry } from '../domain/cart-pricing.js';
import type { SwapItemMoney } from '../domain/swap.js';
import { legsJson } from '../domain/swap-legs.js';
import type { CommerceRunner } from './commerce-runner.js';
import { creditEarnIn, scheduleCreditExpiryIn } from './credit-ledger.js';
import { lockScope } from './lock-scope.js';
import { insertHoldsIn } from './order-holds.js';
import { baselineReaderIn } from './material-baseline.js';
import { closeItemForSwapIn } from './swap-guards.js';
import type { ObligationWriter } from './obligation-store.js';
import {
  isPricing,
  isRefusal,
  loadSwapSubjectIn,
  priceSwapIn,
  readSwapSeed,
  swapRefusalIn,
} from './swap-origin.js';

type Trx = Transaction<DB>;

/** The CAS of a swap close found the row already moved by a competing swap: the unit of work rolls back. */
class SwapLostError extends Error {
  override readonly name = 'SwapLostError';
}

/**
 * `T-SWAP` (ENG-T4 §4.2, ENG-T5 section 3.2): equal-tier (`F4`, EUR 0), downgrade (`F3`) and sub-EUR-0.50 upgrade (`B10`
 * waive) swaps, and the refusal-free `PAYMENT_REQUIRED` answer of a paid upgrade (no write). One `commerceTx`
 * (`runner.http`): L0, the H6 lock set (L1 buyer + referrers, L2 every lineage order), L4 application, L5 item, then
 * the L8 ledger writes; no vendor I/O. Every refusal returns BEFORE the first write. Pure pricing is `planSwap`.
 */
export class KyselySwapStore implements SwapStore {
  constructor(
    private readonly runner: CommerceRunner,
    private readonly ids: IdGen,
    private readonly clock: ClockPort,
    private readonly writer: ObligationWriter,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async swap(applicantId: string, applicationId: string, target: CartItem): Promise<SwapOutcome> {
    try {
      return await this.runner.http(applicantId, (trx) =>
        this.swapIn(trx, applicantId, applicationId, target),
      );
    } catch (error) {
      if (error instanceof SwapLostError) return { kind: 'SWAP_LOCKED' };
      throw error;
    }
  }

  private async swapIn(
    trx: Trx,
    applicantId: string,
    applicationId: string,
    target: CartItem,
  ): Promise<SwapOutcome> {
    const seed = await readSwapSeed(trx, applicantId, applicationId);
    if (seed === undefined) return { kind: 'NOT_FOUND' };
    // L1 = the buyer AND the referrers, taken as ONE ascending set (H6 point 3); L2 follows inside the same protocol
    const scope = await lockScope(trx, seed.orderIds, [applicantId], (owners) =>
      this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', owners: owners.length }),
    );
    if (!scope.lockedOwners.has(applicantId)) return { kind: 'NOT_FOUND' };
    const applicant = await trx
      .selectFrom('identity.applicant')
      .select('deletion_requested_at')
      .where('id', '=', applicantId)
      .executeTakeFirst();
    if (applicant === undefined || applicant.deletion_requested_at !== null)
      return { kind: 'STATE_CONFLICT', detail: 'the account is being deleted' };
    // L4 / L5 are taken by the subject load below
    const subject = await loadSwapSubjectIn(trx, applicantId, applicationId, true);
    if (isRefusal(subject)) return subject;
    const refused = await swapRefusalIn(trx, subject);
    if (refused !== undefined) return refused;
    const priced = await priceSwapIn(trx, subject, applicantId, target, this.clock.now(), []);
    if (!isPricing(priced)) return priced;
    const { plan, entry } = priced;
    if (plan.kind === 'UPGRADE_PAID') {
      return {
        kind: 'PAYMENT_REQUIRED',
        quoteInputs: {
          kind: 'SWAP_DELTA',
          application_id: applicationId,
          program_ids: [target.program_id],
          admission_season: target.admission_season,
        },
        deltaCents: plan.delta,
      };
    }
    const { app, item: old, order } = subject;
    const newItemId = await this.insertItemIn(trx, order.id, applicantId, entry, plan.item);
    await insertHoldsIn(trx, order.id, applicantId, [target]);
    // the CAS owners of "one swap per application": each close moves exactly the row it read (a second swap that lost
    // every lock finds 0 rows, rolls back and answers SWAP_LOCKED)
    if (!(await closeItemForSwapIn(trx, old.id)) || !(await closeApplicationForSwapIn(trx, app.id)))
      throw new SwapLostError();
    const snapshot = await readProfileSnapshotIn(trx, applicantId, this.clock.now());
    const [newApplicationId] = await insertApplicationsIn(trx, this.ids, [
      {
        applicantId,
        orderId: order.id,
        orderItemId: newItemId,
        programId: entry.programId,
        programSeasonSpecId: entry.programSeasonSpecId,
        admissionSeason: entry.admissionSeason,
        pricedProfileVersion: priced.matchedProfileVersion,
        pricedAt: this.clock.now(),
        ...(snapshot === undefined ? {} : { matchedProfileSnapshot: snapshot }),
      },
    ]);
    if (newApplicationId === undefined) throw new Error('swap: the replacement application was not created');
    if (plan.credit > 0n) {
      const rootId = await creditEarnIn(trx, this.ids, {
        applicantId,
        creditType: 'SWAP_CREDIT',
        initialStatus: 'AVAILABLE',
        amountCents: plan.credit,
        seasonCode: order.season_code,
        reasonCode: 'PRE_PREFILL_SWAP_CREDIT',
        orderId: order.id,
        orderItemId: old.id,
      });
      await scheduleCreditExpiryIn(trx, this.ids, rootId);
    }
    if (plan.kind === 'UPGRADE_WAIVED') {
      // B10: a delta below the Stripe minimum is waived; the payer still gets the receipt with the waived-delta footer
      await this.writer.enqueueIn(trx, {
        kind: 'SEND_RECEIPT',
        dedupeKey: `mail:swap-waived:${newItemId}`,
        orderId: order.id,
        orderItemId: newItemId,
        paymentIntentId: null,
        reasonCode: 'SWAP_DELTA_WAIVED',
      });
    }
    return {
      kind: 'SWAPPED',
      swapKind: plan.kind === 'UPGRADE_WAIVED' ? 'SWAP_DELTA_WAIVED' : plan.kind,
      closedApplicationId: app.id,
      applicationId: newApplicationId,
      orderItemId: newItemId,
      newPriceCents: plan.item.entitled,
      swapCreditCents: plan.credit,
    };
  }

  /** `L-2`: every money column is written explicitly (the entitled value is never left to a default). */
  private async insertItemIn(
    trx: Trx,
    orderId: string,
    buyerId: string,
    entry: CatalogEntry,
    m: SwapItemMoney,
  ): Promise<string> {
    const id = this.ids.next();
    const baselineColumnsOf = await baselineReaderIn(trx, buyerId);
    await trx
      .insertInto('commerce.order_item')
      .values({
        id,
        order_id: orderId,
        program_id: entry.programId,
        program_season_spec_id: entry.programSeasonSpecId,
        admission_season: entry.admissionSeason,
        pricing_tier_code: m.tier,
        unit_price_eur_cents: m.unitPrice.toString(),
        discount_eur_cents: m.discount.toString(),
        effective_cash_eur_cents: m.effectiveCash.toString(),
        entitled_value_eur_cents: m.entitled.toString(),
        promo_credit_backed_eur_cents: m.promoBacked.toString(),
        source_payment_legs_json: legsJson(m.legs),
        refunded_eur_cents: '0',
        item_status: 'ACTIVE',
        // ruling 1: a swap freezes the NEW programme's facts and the buyer's budget at this moment
        ...baselineColumnsOf(entry),
      })
      .execute();
    return id;
  }
}
