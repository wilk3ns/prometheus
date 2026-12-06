import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mrzHmac } from '../src/modules/vault/domain/mrz.js';
import { openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, ensurePeerCode, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T5-M-C][gate 6][ENG-T5 5.2 step 3][TECH_CONSULT-9 M9] the retroactive 4-factor passport check: a validated PASSPORT_BIO moves the
 * referrer's `PENDING_PASSPORT_MRZ` reward to AVAILABLE (all four factors distinct), HELD_SIBLING_REVIEW (clean passport, same
 * card) or CLAWED_BACK (the passport is held by another applicant), under the commerce lock protocol.
 */
describe('[T5-M-C][gate 6] MRZ referral reconcile', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  const db = () => h.runtime.db;
  const PEPPER = 'p'.repeat(32);
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });

  const paid = async (s: Session, promo?: string, card?: string) => {
    const q = await c.quoteOk(s, [cat.t3, cat.t1], promo);
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const row = await c.orderRow(String(o.body['order_id']));
    expect(
      (await c.pay(row.provider_payment_intent_id ?? '', card === undefined ? {} : { cardFingerprint: card }))
        .status,
    ).toBe(200);
    return row.id;
  };

  /** referrer pays, referee pays with the referrer's code, the 72 h vest runs: the reward waits for a passport. */
  async function pending(tag: string) {
    const referrer = await c.buyer(`${tag}-referrer`);
    await paid(referrer, undefined, `fp_${tag}_referrer`);
    const code = await ensurePeerCode(
      db(),
      referrer.applicantId,
      `REF${randomUUID().slice(0, 8).toUpperCase()}`,
    );
    const referee = await c.buyer(`${tag}-referee`);
    const orderId = await paid(referee, code, `fp_${tag}_referee`);
    const reward = await db()
      .selectFrom('commerce.credit_head')
      .select(['id', 'root_id'])
      .where('applicant_id', '=', referrer.applicantId)
      .where('credit_type', '=', 'PROMO_CREDIT')
      .executeTakeFirstOrThrow();
    await c.resolveApplications(referee.applicantId);
    await c.timeTravel(73);
    const head = () =>
      db()
        .selectFrom('commerce.credit_head')
        .select(['status', 'id'])
        .where('root_id', '=', reward.root_id ?? '')
        .executeTakeFirstOrThrow();
    expect((await head()).status).toBe('PENDING_PASSPORT_MRZ');
    return { referrer, referee, orderId, head };
  }
  const reconcile = (applicantId: string, hmac: string) =>
    h.runtime.commerce.mrzReferrals.reconcile({ applicantId, icaoMrzHmac: hmac, pepperVersion: 1 });
  const mrz = (docNo: string) => mrzHmac(PEPPER, 'AZE', docNo, '1999-05-04');

  it('all four factors distinct: PENDING_PASSPORT_MRZ -> AVAILABLE, the passport signal is stored as a keyed HMAC (never the raw zone), a second call changes nothing', async () => {
    const t = await pending('avail');
    const hmac = mrz(`A${randomUUID().slice(0, 7).toUpperCase()}`);
    expect(await reconcile(t.referee.applicantId, hmac)).toMatchObject({
      recorded: true,
      duplicate: false,
      available: 1,
      held: 0,
      clawedBack: 0,
    });
    expect((await t.head()).status).toBe('AVAILABLE');
    const signal = await db()
      .selectFrom('commerce.fraud_identity_signal')
      .select(['icao_mrz_hmac', 'pepper_version'])
      .where('applicant_id', '=', t.referee.applicantId)
      .executeTakeFirstOrThrow();
    expect(signal).toEqual({ icao_mrz_hmac: hmac, pepper_version: 1 });
    expect(signal.icao_mrz_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(await reconcile(t.referee.applicantId, hmac)).toMatchObject({
      available: 0,
      held: 0,
      clawedBack: 0,
    });
    expect((await t.head()).status).toBe('AVAILABLE');
  }, 120_000);

  it('the passport is already held by ANOTHER applicant: CLAWED_BACK (DUP_PASSPORT_MRZ), the reward never becomes spendable', async () => {
    const t = await pending('dup');
    const hmac = mrz(`D${randomUUID().slice(0, 7).toUpperCase()}`);
    const stranger = await c.buyer('dup-stranger');
    await db()
      .insertInto('commerce.fraud_identity_signal')
      .values({
        applicant_id: stranger.applicantId,
        email_canonical_hmac: 'e'.repeat(64),
        icao_mrz_hmac: hmac,
        pepper_version: 1,
      })
      .execute();
    expect(await reconcile(t.referee.applicantId, hmac)).toMatchObject({
      recorded: true,
      duplicate: true,
      available: 0,
      clawedBack: 1,
    });
    expect((await t.head()).status).toBe('CLAWED_BACK');
  }, 120_000);

  it("the referee's passport equals the REFERRER's: CLAWED_BACK (the referral was one person)", async () => {
    const t = await pending('self');
    const hmac = mrz(`S${randomUUID().slice(0, 7).toUpperCase()}`);
    await reconcile(t.referrer.applicantId, hmac);
    expect(await reconcile(t.referee.applicantId, hmac)).toMatchObject({ duplicate: true, clawedBack: 1 });
    expect((await t.head()).status).toBe('CLAWED_BACK');
  }, 120_000);

  it('a clean passport but the SAME card as the referrer: HELD_SIBLING_REVIEW + ONE P1 (an Ops decision, never automatic)', async () => {
    const t = await pending('held');
    const card = await db()
      .selectFrom('commerce.fraud_identity_signal')
      .select('card_fingerprint_hmac')
      .where('applicant_id', '=', t.referrer.applicantId)
      .executeTakeFirstOrThrow();
    await db()
      .updateTable('commerce.fraud_identity_signal')
      .set({ card_fingerprint_hmac: card.card_fingerprint_hmac })
      .where('applicant_id', '=', t.referee.applicantId)
      .execute();
    const events = captureEvents();
    try {
      expect(
        await reconcile(t.referee.applicantId, mrz(`H${randomUUID().slice(0, 7).toUpperCase()}`)),
      ).toMatchObject({ held: 1, available: 0, clawedBack: 0 });
      expect((await t.head()).status).toBe('HELD_SIBLING_REVIEW');
      expect(events.named('REFERRAL_HELD_SIBLING_REVIEW')).toHaveLength(1);
      expect(events.named('REFERRAL_HELD_SIBLING_REVIEW')[0]).toMatchObject({ severity: 'P1' });
    } finally {
      events.restore();
    }
  }, 120_000);

  it('an applicant with no referral reward is just recorded: nothing moves and the call is harmless', async () => {
    const s = await c.buyer('mrz-none');
    expect(await reconcile(s.applicantId, mrz(`N${randomUUID().slice(0, 7).toUpperCase()}`))).toMatchObject({
      recorded: true,
      available: 0,
      held: 0,
      clawedBack: 0,
    });
  }, 60_000);
});
