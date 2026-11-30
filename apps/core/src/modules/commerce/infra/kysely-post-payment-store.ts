import type { CartItem } from '@prometheus/contracts';
import { withSerializable, type Database, type DB } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import {
  SWAPPABLE_STATUSES,
  insertApplicationsIn,
  lockApplicationIn,
  scheduleTimerIn,
  setApplicationStatusIn,
} from '../../apps/index.js';
import { catalogKey } from '../domain/cart-pricing.js';
import { checkCartItem, isPricingTier } from '../domain/rules.js';
import type {
  OrderItemView,
  PostPaymentStore,
  ScenarioAOutcome,
  SwapOutcome,
  VestOutcome,
} from '../app/ports.js';
import { COMMERCE_TX, loadCatalogEntries, loadPrices } from './commerce-reads.js';
import { creditEarnIn, creditTransitionIn, headsOfRootIn } from './credit-ledger.js';
import { loadOrder, toItemView } from './order-views.js';

/**
 * Post-payment units of work (ENG-T4 §4.1, §4.3): pre-submission swaps, the Scenario A choice, WF-09 reward vesting,
 * credit expiry and the U-2 commerce cleanup. Every credit movement goes through the SECURITY DEFINER ledger
 * functions inside a SERIALIZABLE transaction.
 */
type Trx = Transaction<DB>;

const U2_JUSTIFICATION = 'U-2 account deletion (GDPR Art. 17): unvested credit withdrawn';

interface Signals {
  readonly email: string | null;
  readonly phone: string | null;
  readonly card: string | null;
  readonly mrz: string | null;
}

async function signalsIn(trx: Trx, applicantId: string | null): Promise<Signals> {
  if (applicantId === null) return { email: null, phone: null, card: null, mrz: null };
  const s = await trx
    .selectFrom('commerce.fraud_identity_signal')
    .selectAll()
    .where('applicant_id', '=', applicantId)
    .executeTakeFirst();
  if (s !== undefined) {
    return {
      email: s.email_canonical_hmac,
      phone: s.phone_hmac,
      card: s.card_fingerprint_hmac,
      mrz: s.icao_mrz_hmac,
    };
  }
  const a = await trx
    .selectFrom('identity.applicant')
    .select('email_canonical_hmac')
    .where('id', '=', applicantId)
    .executeTakeFirst();
  return { email: a?.email_canonical_hmac ?? null, phone: null, card: null, mrz: null };
}

/** Two applicants collide when ANY non-null dedupe signal is equal (NULL never collides). */
function collides(a: Signals, b: Signals): boolean {
  const eq = (x: string | null, y: string | null) => x !== null && y !== null && x === y;
  return eq(a.email, b.email) || eq(a.phone, b.phone) || eq(a.card, b.card) || eq(a.mrz, b.mrz);
}

export class KyselyPostPaymentStore implements PostPaymentStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly clock: ClockPort,
  ) {}

  private async scheduleExpiryIn(trx: Trx, rootId: string): Promise<void> {
    const root = await trx
      .selectFrom('commerce.credit_ledger')
      .select('expires_at')
      .where('id', '=', rootId)
      .executeTakeFirstOrThrow();
    await scheduleTimerIn(trx, this.ids, {
      kind: 'CREDIT_EXPIRY',
      dedupeKey: `credit-expiry:${rootId}`,
      targetId: rootId,
      runAt: root.expires_at,
    });
  }

  swap(applicantId: string, applicationId: string, item: CartItem): Promise<SwapOutcome> {
    return withSerializable(
      this.db,
      async (trx): Promise<SwapOutcome> => {
        const app = await lockApplicationIn(trx, applicationId, applicantId);
        if (app === undefined) return { kind: 'NOT_FOUND' };
        if (app.swapLockedAt !== null || !SWAPPABLE_STATUSES.some((s) => s === app.status))
          return { kind: 'LOCKED' };
        const order = await loadOrder(trx, app.orderId, true);
        const old = order?.items.find((i) => i.id === app.orderItemId);
        if (order === undefined || old === undefined) return { kind: 'NOT_FOUND' };
        const entry = (await loadCatalogEntries(trx, [item])).get(
          catalogKey(item.program_id, item.admission_season),
        );
        const verdict = checkCartItem(entry, this.clock.now());
        if (verdict !== 'OK' || entry === undefined || !isPricingTier(entry.pricingTier)) {
          return {
            kind: 'PRICING_FAILED',
            failure: { kind: verdict === 'OK' ? 'OUT_OF_CATALOG' : verdict, programId: item.program_id },
          };
        }
        const newPrice = (await loadPrices(trx, order.catalogUsed))[entry.pricingTier];
        if (newPrice > old.effectiveCash) {
          return {
            kind: 'PAYMENT_REQUIRED',
            deltaCents: newPrice - old.effectiveCash,
            oldItemId: old.id,
            paidCashCents: old.effectiveCash,
          };
        }
        await setApplicationStatusIn(trx, app.id, 'SWAPPED_CLOSED');
        await trx
          .updateTable('commerce.order_item')
          .set({ item_status: 'SWAPPED_PRE_PREFILL' })
          .where('id', '=', old.id)
          .execute();
        const newItemId = this.ids.next();
        await trx
          .insertInto('commerce.order_item')
          .values({
            id: newItemId,
            order_id: order.id,
            program_id: entry.programId,
            program_season_spec_id: entry.programSeasonSpecId,
            admission_season: entry.admissionSeason,
            pricing_tier_code: entry.pricingTier,
            unit_price_eur_cents: newPrice.toString(),
            discount_eur_cents: '0',
            effective_cash_eur_cents: newPrice.toString(),
          })
          .execute();
        const [newApplicationId] = await insertApplicationsIn(trx, this.ids, [
          {
            applicantId,
            orderId: order.id,
            orderItemId: newItemId,
            programId: entry.programId,
            programSeasonSpecId: entry.programSeasonSpecId,
            admissionSeason: entry.admissionSeason,
          },
        ]);
        const credit = old.effectiveCash - newPrice;
        if (credit > 0n) {
          const rootId = await creditEarnIn(trx, this.ids, {
            applicantId,
            creditType: 'SWAP_CREDIT',
            initialStatus: 'AVAILABLE',
            amountCents: credit,
            seasonCode: order.seasonCode,
            reasonCode: 'PRE_PREFILL_SWAP_CREDIT',
            orderId: order.id,
            orderItemId: old.id,
          });
          await this.scheduleExpiryIn(trx, rootId);
        }
        return { kind: 'SWAPPED', applicationId: newApplicationId ?? '', swapCreditCents: credit };
      },
      COMMERCE_TX,
    );
  }

  async scenarioAItem(
    applicantId: string,
    orderId: string,
    itemId: string,
  ): Promise<OrderItemView | undefined> {
    const r = await this.db
      .selectFrom('commerce.order_item as i')
      .innerJoin('commerce.order as o', 'o.id', 'i.order_id')
      .selectAll('i')
      .where('i.id', '=', itemId)
      .where('i.order_id', '=', orderId)
      .where('o.applicant_id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined ? undefined : toItemView(r);
  }

  private async pendingItemIn(trx: Trx, itemId: string) {
    return trx
      .selectFrom('commerce.order_item as i')
      .innerJoin('commerce.order as o', 'o.id', 'i.order_id')
      .select([
        'i.id',
        'i.order_id',
        'i.effective_cash_eur_cents',
        'o.applicant_id',
        'o.season_code',
        'o.order_ref',
        'o.gross_eur_cents',
      ])
      .where('i.id', '=', itemId)
      .where('i.item_status', '=', 'CREDITED_INELIGIBLE')
      .where('i.scenario_a_choice_pending', '=', true)
      .forUpdate()
      .executeTakeFirst();
  }

  scenarioACredit(itemId: string): Promise<ScenarioAOutcome> {
    return withSerializable(
      this.db,
      async (trx): Promise<ScenarioAOutcome> => {
        const item = await this.pendingItemIn(trx, itemId);
        if (item === undefined || item.applicant_id === null) return { kind: 'NOT_PENDING' };
        const amount = BigInt(item.effective_cash_eur_cents);
        const rootId = await creditEarnIn(trx, this.ids, {
          applicantId: item.applicant_id,
          creditType: 'SWAP_CREDIT',
          initialStatus: 'AVAILABLE',
          amountCents: amount,
          seasonCode: item.season_code,
          reasonCode: 'SCENARIO_A',
          orderId: item.order_id,
          orderItemId: item.id,
        });
        await this.scheduleExpiryIn(trx, rootId);
        await trx
          .updateTable('commerce.order_item')
          .set({ scenario_a_choice_pending: false })
          .where('id', '=', item.id)
          .execute();
        return { kind: 'DONE', amountCents: amount, orderRef: item.order_ref };
      },
      COMMERCE_TX,
    );
  }

  scenarioARefunded(itemId: string): Promise<ScenarioAOutcome> {
    return withSerializable(
      this.db,
      async (trx): Promise<ScenarioAOutcome> => {
        const item = await this.pendingItemIn(trx, itemId);
        if (item === undefined) return { kind: 'NOT_PENDING' };
        await trx
          .updateTable('commerce.order_item')
          .set({
            refunded_eur_cents: item.effective_cash_eur_cents,
            item_status: 'REFUNDED',
            scenario_a_choice_pending: false,
          })
          .where('id', '=', item.id)
          .execute();
        const refunded = await trx
          .selectFrom('commerce.order_item')
          .select((eb) => eb.fn.sum<string>('refunded_eur_cents').as('total'))
          .where('order_id', '=', item.order_id)
          .executeTakeFirstOrThrow();
        const full = BigInt(refunded.total) >= BigInt(item.gross_eur_cents);
        await trx
          .updateTable('commerce.order')
          .set({ status: full ? 'REFUNDED' : 'PARTIALLY_REFUNDED' })
          .where('id', '=', item.order_id)
          .where('status', 'in', ['PAID', 'PARTIALLY_REFUNDED'])
          .execute();
        return { kind: 'DONE', amountCents: BigInt(item.effective_cash_eur_cents), orderRef: item.order_ref };
      },
      COMMERCE_TX,
    );
  }

  vest(targetId: string, target: 'CREDIT' | 'CAC_PAYOUT'): Promise<VestOutcome> {
    return withSerializable(
      this.db,
      async (trx): Promise<VestOutcome> => {
        if (target === 'CAC_PAYOUT') {
          const payout = await trx
            .selectFrom('commerce.cac_payout as p')
            .innerJoin('commerce.order as o', 'o.id', 'p.referee_order_id')
            .select(['p.status', 'o.status as order_status'])
            .where('p.id', '=', targetId)
            .forUpdate()
            .executeTakeFirst();
          if (payout === undefined || payout.status !== 'PENDING_VEST') return 'NOT_PENDING';
          const bad = ['REFUNDED', 'CANCELLED', 'DISPUTED', 'FAILED'].includes(payout.order_status);
          await trx
            .updateTable('commerce.cac_payout')
            .set({ status: bad ? 'CLAWED_BACK' : 'APPROVED' })
            .where('id', '=', targetId)
            .execute();
          return bad ? 'CLAWED_BACK' : 'APPROVED';
        }
        const head = (await headsOfRootIn(trx, targetId)).find((h) => h.status === 'PENDING_VEST');
        if (head === undefined || head.orderId === null) return 'NOT_PENDING';
        const order = await trx
          .selectFrom('commerce.order')
          .select(['status', 'applicant_id'])
          .where('id', '=', head.orderId)
          .executeTakeFirst();
        const referee = await signalsIn(trx, order?.applicant_id ?? null);
        const referrer = await signalsIn(trx, head.applicantId);
        const clawBack =
          order === undefined ||
          ['REFUNDED', 'CANCELLED', 'DISPUTED', 'FAILED'].includes(order.status) ||
          collides(referee, referrer);
        if (clawBack) {
          await creditTransitionIn(trx, this.ids, head.id, 'CLAWED_BACK', 'VEST_RESULT');
          return 'CLAWED_BACK';
        }
        if (referee.mrz === null) {
          // passport not vetted yet (T5 Stage 5): the referral waits for a distinct ICAO MRZ
          await creditTransitionIn(trx, this.ids, head.id, 'PENDING_PASSPORT_MRZ', 'VEST_RESULT');
          return 'PENDING_PASSPORT_MRZ';
        }
        await creditTransitionIn(trx, this.ids, head.id, 'AVAILABLE', 'VEST_RESULT');
        await this.scheduleExpiryIn(trx, targetId);
        return 'AVAILABLE';
      },
      COMMERCE_TX,
    );
  }

  expireCreditRoot(rootId: string): Promise<number> {
    return withSerializable(
      this.db,
      async (trx) => {
        let n = 0;
        for (const h of await headsOfRootIn(trx, rootId)) {
          if (h.status !== 'AVAILABLE') continue;
          await creditTransitionIn(trx, this.ids, h.id, 'EXPIRED', 'EXPIRY');
          n += 1;
        }
        return n;
      },
      COMMERCE_TX,
    );
  }

  prepareAccountDeletion(applicantId: string): Promise<string[]> {
    return withSerializable(
      this.db,
      async (trx) => {
        const heads = await trx
          .selectFrom('commerce.credit_head')
          .select(['id', 'status'])
          .where('applicant_id', '=', applicantId)
          .where('status', 'in', ['AVAILABLE', 'PENDING_VEST', 'PENDING_PASSPORT_MRZ', 'HELD_SIBLING_REVIEW'])
          .execute();
        for (const h of heads) {
          if (h.id === null) continue;
          if (h.status === 'AVAILABLE') await creditTransitionIn(trx, this.ids, h.id, 'EXPIRED', 'EXPIRY');
          else
            await creditTransitionIn(trx, this.ids, h.id, 'CLAWED_BACK', 'OPS_CORRECTION', U2_JUSTIFICATION);
        }
        // referral codes nobody used die with the account (a used one is still referenced by its orders)
        await trx
          .deleteFrom('commerce.promo_code')
          .where('owner_applicant_id', '=', applicantId)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('commerce.order')
                  .select(sql`1`.as('x'))
                  .whereRef('commerce.order.promo_code', '=', 'commerce.promo_code.code'),
              ),
            ),
          )
          .execute();
        const orders = await trx
          .updateTable('commerce.order')
          .set({ guardian_name: null, guardian_email: null })
          .where('applicant_id', '=', applicantId)
          .returning('id')
          .execute();
        return orders.map((o) => o.id);
      },
      COMMERCE_TX,
    );
  }
}
