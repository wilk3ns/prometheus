import { randomUUID } from 'node:crypto';
import { ORDER_REF_RE, PEER_PROMO_CODE_RE } from '@prometheus/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PrmCode from '../src/modules/commerce/domain/prm-code.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, ensurePeerCode, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/** Scripted draws of the CSPRNG code generator (test-local: no production toggle). */
const script = vi.hoisted(() => ({ draws: [] as string[] }));
vi.mock('../src/modules/commerce/domain/prm-code.js', async (importOriginal) => {
  const real = await importOriginal<typeof PrmCode>();
  return {
    ...real,
    peerCodeFromBytes: (bytes: Uint8Array) => script.draws.shift() ?? real.peerCodeFromBytes(bytes),
  };
});

/**
 * [T5-G3][ENG-T5 section 3.3][L3][L4] the CSPRNG peer-referral code `PRM-XXXXXXXX` minted in T-PAID of an applicant's first
 * paid CART order: collision-safe (`ON CONFLICT DO NOTHING RETURNING`, no 23505 inside the transaction), never fails a
 * payment, and cannot be confused with an order reference.
 */
describe('[T5-G3][L3][L4] PRM peer-referral codes', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(() => {
    script.draws.length = 0;
  });
  const db = () => h.runtime.db;
  const codesOf = (applicantId: string) =>
    db()
      .selectFrom('commerce.promo_code')
      .select(['code', 'kind', 'active'])
      .where('owner_applicant_id', '=', applicantId)
      .execute();
  const pay = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, ...placed };
  };

  it('the first paid CART order mints exactly one code (PRM- + 8 unambiguous characters); later orders mint no second one', async () => {
    const { s } = await pay('prm-first');
    const codes = await codesOf(s.applicantId);
    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatchObject({ kind: 'PEER_REFERRAL', active: true });
    expect(codes[0]?.code).toMatch(PEER_PROMO_CODE_RE);
    const more = await c.placeOrder(s, [cat.t1]);
    expect(await c.payStatus(more.intentId)).toBe('PAID');
    expect(await codesOf(s.applicantId)).toHaveLength(1);
  });

  it('the minted code is a working promo code for another student', async () => {
    const owner = await pay('prm-owner');
    const code = (await codesOf(owner.s.applicantId))[0]?.code ?? '';
    const referee = await c.buyer('prm-referee');
    const q = await c.quoteOk(referee, [cat.t3, cat.t2], code);
    expect(q['promo_status']).toBe('APPLIED');
  });

  it('a colliding draw is retried with a fresh code: the code still lands, the payment is unaffected, no unique-violation escapes', async () => {
    const other = await pay('prm-collide-owner');
    const taken = (await codesOf(other.s.applicantId))[0]?.code ?? '';
    script.draws.push(taken, taken, taken); // three draws hit the owner's code (PK conflict), the fourth is random
    const events = captureEvents();
    let paid: { s: { applicantId: string } };
    try {
      paid = await pay('prm-collide');
    } finally {
      events.restore();
    }
    const codes = await codesOf(paid.s.applicantId);
    expect(codes).toHaveLength(1);
    expect(codes[0]?.code).not.toBe(taken);
    expect(events.named('PRM_MINT_EXHAUSTED')).toEqual([]);
  });

  it('five colliding draws exhaust the attempts: P1 PRM_MINT_EXHAUSTED, NO code, and the payment still succeeds (never fail T-PAID)', async () => {
    const other = await pay('prm-exh-owner');
    const taken = (await codesOf(other.s.applicantId))[0]?.code ?? '';
    script.draws.push(taken, taken, taken, taken, taken);
    const events = captureEvents();
    let paid: { s: { applicantId: string }; orderId: string };
    try {
      paid = await pay('prm-exh');
    } finally {
      events.restore();
    }
    expect((await c.orderRow(paid.orderId)).status).toBe('PAID');
    expect(await codesOf(paid.s.applicantId)).toEqual([]);
    expect(events.named('PRM_MINT_EXHAUSTED')).toHaveLength(1);
    expect(events.named('PRM_MINT_EXHAUSTED')[0]).toMatchObject({
      severity: 'P1',
      applicantId: paid.s.applicantId,
    });
  });

  it('an applicant who already owns a code is not minted another and raises nothing', async () => {
    const s = await c.buyer('prm-has');
    const mine = await ensurePeerCode(db(), s.applicantId, 'PRM-HASCODE2');
    const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
    const events = captureEvents();
    try {
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
    } finally {
      events.restore();
    }
    expect((await codesOf(s.applicantId)).map((x) => x.code)).toEqual([mine]);
    expect(events.named('PRM_MINT_EXHAUSTED')).toEqual([]);
  });

  it('L4 contract: the code and the order reference are disjoint shapes, and an order-reference-shaped promo input is the ordinary unknown code', async () => {
    const s = await c.buyer('prm-ref');
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const ref = (await c.orderRow(orderId)).order_ref;
    expect(ref).toMatch(ORDER_REF_RE);
    expect(ref).not.toMatch(PEER_PROMO_CODE_RE);
    expect('PRM-ABCDEFGH').toMatch(PEER_PROMO_CODE_RE);
    for (const bad of [
      'PRM-ABCDEFG0',
      'PRM-ABCDEFG1',
      'PRM-ABCDEFGI',
      'PRM-ABCDEFGO',
      'PRM-abcdefgh',
      'PRM-ABCDEFG',
      'PRM-ABCDEFGHJ',
    ])
      expect(bad, bad).not.toMatch(PEER_PROMO_CODE_RE);
    const other = await c.buyer('prm-ref-2');
    const q = await c.quoteOk(other, [cat.t3, cat.t2], ref);
    expect(q['promo_status']).toBe('UNKNOWN_CODE');
    expect(q['promo_discount_eur_cents']).toBe(0);
  });
});
