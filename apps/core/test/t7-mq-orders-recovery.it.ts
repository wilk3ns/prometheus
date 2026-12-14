import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CartQuoteResponse,
  CreateOrderResponse,
  OrderListResponse,
  OrderRead,
  ParentLinkResponse,
  PayStatusResponse,
  PaymentSessionResponse,
  ProblemDetails,
  ShareLinkRegenerateResponse,
} from '@prometheus/contracts';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { FAILED_CONFIRM_CAP } from '../src/modules/commerce/domain/rules.js';

/**
 * [T7-M-Q][R4c M-18..M-21][ADR-S-T7-21][guardrails: GR-LEG-005 checkout evidence, money integrity, card-testing cap] the order list and read, the parent link that is reused instead of re-minted, the quote that EXPIRED
 * (not "the price changed"), the order fully covered by credit, and the retry of a declined payment on the SAME order with the per-order failed-confirmation cap.
 */
describe('[T7-M-Q] order list, parent link reuse, expiry, 0-euro orders, decline retry and cap', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  const fake = () => h.runtime.adapters.stripeFake;
  const get = (s: Session, path: string) => call(h, 'GET', path, { token: s.accessToken });
  const post = (s: Session, path: string, body?: unknown) =>
    call(h, 'POST', path, { token: s.accessToken, ...(body === undefined ? {} : { body }) });
  const parentLink = (
    s: Session,
    quoteId: unknown,
    extra: Record<string, unknown> = {},
    idem: string | true = true,
  ) =>
    call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem,
      body: { quote_id: quoteId, ...extra },
    });
  const tokenOf = (shareUrl: unknown): string => String(shareUrl).split('#')[1] ?? '';
  const resolve = (token: string) => call(h, 'POST', '/api/v1/pay/resolve', { body: { token } });
  const list = async (s: Session) => {
    const r = await get(s, '/api/v1/orders');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return OrderListResponse.parse(r.body);
  };
  /** The vendor reports `n` failed confirmations of the order's intent (decline codes as Stripe sends them). */
  const failConfirms = async (intentId: string, n: number): Promise<void> => {
    for (let i = 0; i < n; i += 1) {
      fake().confirm(intentId, { outcome: 'declined', declineCode: 'do_not_honor' });
      const r = await c.webhook(fake().signedEvent('payment_intent.payment_failed', intentId));
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
  };

  describe('GET /orders and GET /orders/:id (item 3)', () => {
    it("lists the applicant's open order first with names, payment state and attempts, restores it by current_open_order_id after the payment has been taken, and never shows another applicant's order", async () => {
      const s = await c.buyer('mq-list');
      expect((await list(s)).orders).toEqual([]);
      expect((await list(s)).current_open_order_id).toBeNull();
      const q = await c.quoteOk(s, [cat.t1, cat.t2]);
      CartQuoteResponse.parse(q);
      const o = await c.order(s, q['quote_id']);
      expect(o.status).toBe(201);
      const created = CreateOrderResponse.parse(o.body);
      let l = await list(s);
      expect(l.current_open_order_id).toBe(created.order_id);
      expect(l.orders).toHaveLength(1);
      expect(l.orders[0]).toMatchObject({
        order_id: created.order_id,
        kind: 'CART',
        status: 'PENDING_PAYMENT',
        is_open: true,
        payment_state: 'AWAITING_PAYMENT',
        paid_by_role: 'STUDENT',
        parent_link: null,
        swap_target: null,
        attempts: {
          failed_confirms_24h: 0,
          max_failed_confirms_24h: FAILED_CONFIRM_CAP,
          remaining: FAILED_CONFIRM_CAP,
        },
      });
      expect(l.orders[0]?.items.map((i) => i.program_name).sort()).toEqual(['BSc a', 'BSc b']);
      expect(l.orders[0]?.items.every((i) => i.university_name.startsWith('Commerce IT University'))).toBe(
        true,
      );
      const read = await get(s, `/api/v1/orders/${created.order_id}`);
      expect(OrderRead.parse(read.body)).toEqual(l.orders[0]);

      // "unconfirmed": Stripe took the money, the client lost the answer; after a reload the list restores the order and then shows it PAID
      const row = await c.orderRow(created.order_id);
      expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
      l = await list(s);
      expect(l.current_open_order_id).toBeNull();
      expect(l.orders[0]).toMatchObject({
        order_id: created.order_id,
        status: 'PAID',
        is_open: false,
        payment_state: 'PAID',
      });
      expect(l.orders[0]?.paid_at).not.toBeNull();

      // owner only: the same applicant's list is theirs alone, and a foreign id is NOT_FOUND (control: the owner reads it)
      const stranger = await c.buyer('mq-list-other');
      expect((await list(stranger)).orders).toEqual([]);
      const foreign = await get(stranger, `/api/v1/orders/${created.order_id}`);
      expect([foreign.status, foreign.body['code']]).toEqual([404, 'NOT_FOUND']);
      expect((await get(s, `/api/v1/orders/${created.order_id}`)).status).toBe(200);
      expect((await call(h, 'GET', '/api/v1/orders', {})).status).toBe(401);
    });

    it('open orders come before settled ones, newest first; a closed (cancelled) order is not listed', async () => {
      const s = await c.buyer('mq-list-order');
      const first = await c.placeOrder(s, [cat.t1, cat.t2]);
      expect(await c.payStatus(first.intentId)).toBe('PAID');
      const open = await c.order(s, (await c.quoteOk(s, [cat.t3, cat.t3b]))['quote_id']);
      expect(open.status, JSON.stringify(open.body)).toBe(201);
      const replaced = await c.order(s, (await c.quoteOk(s, [cat.t3, cat.t3b]))['quote_id']);
      expect(replaced.status).toBe(201);
      const l = await list(s);
      expect(l.orders.map((x) => [x.order_id, x.status])).toEqual([
        [String(replaced.body['order_id']), 'PENDING_PAYMENT'],
        [first.orderId, 'PAID'],
      ]);
      expect(l.current_open_order_id).toBe(String(replaced.body['order_id']));
    });
  });

  describe('M-18: the parent link is reused, replaced only on request', () => {
    it('the same cart answers "link exists" without the token and the sent link keeps working; Replace mints a new one and kills the old; a changed cart closes the old order and says so', async () => {
      const s = await c.buyer('mq-parent');
      const q1 = await c.quoteOk(s, [cat.t1, cat.t2]);
      const idem = randomUUID();
      const first = await parentLink(s, q1['quote_id'], {}, idem);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const created = ParentLinkResponse.parse(first.body);
      expect(created).toMatchObject({ link_state: 'CREATED', replaced_order_ids: [] });
      expect(created.share_url).toMatch(/\/p\/#[A-Za-z0-9_-]{43}$/);
      const token1 = tokenOf(created.share_url);
      expect((await resolve(token1)).status).toBe(200);

      // the idempotent replay of the same request never carries the token (nothing stores it)
      const replay = await parentLink(s, q1['quote_id'], {}, idem);
      expect(replay.status).toBe(201);
      expect(ParentLinkResponse.parse(replay.body)).toMatchObject({
        order_id: created.order_id,
        link_state: 'EXISTS',
        share_url: null,
      });

      // re-entering the parent path later: a NEW quote of the same cart, a new idempotency key
      const q2 = await c.quoteOk(s, [cat.t1, cat.t2]);
      expect(q2['priced_sha256']).toBe(q1['priced_sha256']);
      const again = await parentLink(s, q2['quote_id']);
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      expect(ParentLinkResponse.parse(again.body)).toMatchObject({
        order_id: created.order_id,
        order_ref: created.order_ref,
        link_state: 'EXISTS',
        share_url: null,
        replaced_order_ids: [],
      });
      expect(JSON.stringify(again.body)).not.toContain(token1);
      expect(adminSql(`SELECT count(*) FROM commerce."order" WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '1',
      );
      expect((await resolve(token1)).status, 'the link already sent still works').toBe(200);
      const listed = (await list(s)).orders[0];
      expect(listed).toMatchObject({
        order_id: created.order_id,
        payment_state: 'AWAITING_PARENT',
        paid_by_role: 'PARENT',
      });
      expect(listed?.parent_link).toMatchObject({ state: 'ACTIVE' });
      expect(JSON.stringify(listed)).not.toContain(token1);
      expect(JSON.stringify(listed)).not.toMatch(/share_url|token/);

      // explicit Replace: a new order and link, the old one is closed and its link answers 410
      const replaced = await parentLink(s, q2['quote_id'], { replace: true });
      expect(replaced.status, JSON.stringify(replaced.body)).toBe(201);
      const second = ParentLinkResponse.parse(replaced.body);
      expect(second.link_state).toBe('CREATED');
      expect(second.order_id).not.toBe(created.order_id);
      expect(second.replaced_order_ids).toEqual([created.order_id]);
      const token2 = tokenOf(second.share_url);
      expect(token2).not.toBe(token1);
      expect((await resolve(token1)).status).toBe(410);
      expect((await resolve(token2)).status).toBe(200);
      expect((await c.orderRow(created.order_id)).status).toBe('CANCELLED');

      // a changed cart closes the old order and says so
      const q3 = await c.quoteOk(s, [cat.t1, cat.t3]);
      const changed = await parentLink(s, q3['quote_id']);
      expect(changed.status, JSON.stringify(changed.body)).toBe(201);
      const third = ParentLinkResponse.parse(changed.body);
      expect(third).toMatchObject({ link_state: 'CREATED', replaced_order_ids: [second.order_id] });
      expect((await resolve(token2)).status).toBe(410);

      // a link that expired is not reused (control): the same cart mints a fresh one
      adminSql(
        `UPDATE commerce.parent_pay_link SET expires_at = now() - interval '1 minute' WHERE order_id = '${third.order_id}'`,
      );
      const q4 = await c.quoteOk(s, [cat.t1, cat.t3]);
      const afterExpiry = await parentLink(s, q4['quote_id']);
      expect(afterExpiry.status, JSON.stringify(afterExpiry.body)).toBe(201);
      expect(ParentLinkResponse.parse(afterExpiry.body)).toMatchObject({
        link_state: 'CREATED',
        replaced_order_ids: [third.order_id],
      });
    });

    it('regenerate keeps its contract, the list shows the link CONSUMED once the parent has paid, and a parent link needs the same programmes as a self order (a paid programme is refused)', async () => {
      const s = await c.buyer('mq-parent-paid');
      const q = await c.quoteOk(s, [cat.t1, cat.t2]);
      const link = ParentLinkResponse.parse((await parentLink(s, q['quote_id'])).body);
      const regen = await call(h, 'POST', `/api/v1/orders/${link.order_id}/share-link/regenerate`, {
        token: s.accessToken,
        idem: true,
      });
      expect(regen.status, JSON.stringify(regen.body)).toBe(201);
      const fresh = ShareLinkRegenerateResponse.parse(regen.body);
      const token = tokenOf(fresh.share_url);
      expect((await list(s)).orders[0]?.parent_link?.state).toBe('ACTIVE');
      const resolved = await resolve(token);
      expect(resolved.status).toBe(200);
      const status = await call(h, 'POST', '/api/v1/pay/status', { body: { token } });
      expect(PayStatusResponse.parse(status.body)).toMatchObject({ state: 'OPEN' });
      const checkout = await call(h, 'POST', '/api/v1/pay/checkout', {
        headers: { 'x-test-ip-country': 'AZ' },
        body: {
          token,
          locale: 'en',
          priced_sha256: resolved.body['priced_sha256'],
          attestations: attestations('en'),
          idempotency_key: randomUUID(),
        },
      });
      expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
      const row = await c.orderRow(link.order_id);
      expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
      const after = (await list(s)).orders[0];
      expect(after).toMatchObject({ status: 'PAID', payment_state: 'PAID', paid_by_role: 'PARENT' });
      expect(after?.parent_link?.state).toBe('CONSUMED');
      expect(
        PayStatusResponse.parse((await call(h, 'POST', '/api/v1/pay/status', { body: { token } })).body)
          .state,
      ).toBe('PAID');
      // the parent has paid: the programmes are bought, a new parent link for them is refused
      const again = await c.quote(s, [cat.t1, cat.t2]);
      expect(again.body['code']).toBe('PROGRAM_ALREADY_PURCHASED');
    });
  });

  describe('M-19: an expired quote is QUOTE_EXPIRED, a moved price is PRICE_CHANGED', () => {
    const expire = (quoteId: unknown) =>
      adminSql(
        `UPDATE commerce.quote SET expires_at = now() - interval '1 second' WHERE id = '${String(quoteId)}'`,
      );

    it('POST /orders and POST /orders/parent-link answer 409 QUOTE_EXPIRED with no new totals; the failing control (a credit earned after the quote) answers PRICE_CHANGED with them', async () => {
      const s = await c.buyer('mq-expired');
      const q = await c.quoteOk(s, [cat.t1, cat.t2]);
      expire(q['quote_id']);
      const self = await c.order(s, q['quote_id']);
      expect([self.status, self.body['code']]).toEqual([409, 'QUOTE_EXPIRED']);
      expect(ProblemDetails.parse(self.body)).not.toHaveProperty('new_totals');
      const q2 = await c.quoteOk(s, [cat.t1, cat.t2]);
      expire(q2['quote_id']);
      const parent = await parentLink(s, q2['quote_id']);
      expect([parent.status, parent.body['code']]).toEqual([409, 'QUOTE_EXPIRED']);
      expect(ProblemDetails.parse(parent.body)).not.toHaveProperty('new_totals');
      expect(parent.body).not.toHaveProperty('new_priced_sha256');
      expect(adminSql(`SELECT count(*) FROM commerce."order" WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '0',
      );

      // control: the price moved (a swap credit appeared after the quote) before the order: PRICE_CHANGED carries the new totals
      const q3 = await c.quoteOk(s, [cat.t1, cat.t2]);
      await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
      const moved = await c.order(s, q3['quote_id']);
      expect([moved.status, moved.body['code']]).toEqual([409, 'PRICE_CHANGED']);
      expect(ProblemDetails.parse(moved.body).new_totals).toBeDefined();
      const movedParent = await parentLink(s, q3['quote_id']);
      expect([movedParent.status, movedParent.body['code']]).toEqual([409, 'PRICE_CHANGED']);
    });
  });

  describe('M-20: an order fully covered by credit needs no card', () => {
    it('creates, settles and receipts without a PaymentIntent, with the same attestation and VAT evidence rows as a paid order (control: the card order of the same cart)', async () => {
      const s = await c.buyer('mq-zero');
      await c.earn(s.applicantId, 'SWAP_CREDIT', 100_000);
      const q = await c.quoteOk(s, [cat.t1, cat.t2]);
      expect(q['gross_eur_cents']).toBe(0);
      const o = await c.order(s, q['quote_id']);
      expect(o.status, JSON.stringify(o.body)).toBe(201);
      const zero = CreateOrderResponse.parse(o.body);
      expect(zero.payment_intent_client_secret).toBeNull();
      expect(zero.gross_eur_cents).toBe(0);
      await c.settle();
      const row = await c.orderRow(zero.order_id);
      expect(row).toMatchObject({
        status: 'PAID',
        provider_payment_intent_id: null,
        gross_eur_cents: '0',
        paid_by_role: 'STUDENT',
      });
      expect(row.receipt_snapshot_json).not.toBeNull();
      expect(row.paid_at).not.toBeNull();
      expect(adminSql(`SELECT count(*) FROM apps.application WHERE order_id = '${zero.order_id}'`)).toBe('2');
      expect(
        adminSql(
          `SELECT count(*) FROM commerce.settlement_obligation WHERE order_id = '${zero.order_id}' AND kind = 'SEND_RECEIPT'`,
        ),
      ).not.toBe('0');
      expect(
        adminSql(
          `SELECT count(*) FROM commerce.credit_head WHERE applicant_id = '${s.applicantId}' AND status = 'CONSUMED'`,
        ),
      ).not.toBe('0');
      expect((await list(s)).orders[0]).toMatchObject({
        order_id: zero.order_id,
        status: 'PAID',
        payment_state: 'PAID',
        gross_eur_cents: 0,
      });

      // the evidence of a card order of the same shape (control)
      const t = await c.buyer('mq-zero-ctl');
      const card = await c.placeOrder(t, [cat.t1, cat.t2]);
      expect(await c.payStatus(card.intentId)).toBe('PAID');
      const evidence = (orderId: string): string =>
        adminSql(
          `SELECT (SELECT count(*) FROM compliance.checkout_attestation_log WHERE order_id = '${orderId}') || '/' || (SELECT count(*) FROM compliance.non_eu_vat_evidence WHERE order_id = '${orderId}' AND outcome = 'ACCEPTED')`,
        );
      // the credit order carries the checkout's attestation row and its ACCEPTED Non-EU evidence (residency, IP); the card order has ONE more evidence row, the one the vendor's card country adds once a card exists
      expect(evidence(zero.order_id)).toBe('1/1');
      expect(evidence(card.orderId)).toBe('1/2');
    });
  });

  describe('M-21: a declined payment is retried on the SAME order; the failed-confirm cap closes the order', () => {
    it('payment-session returns the same intent secret before and after a decline (one order, one PaymentIntent), counts the decline, and refuses an order that is not an open card order', async () => {
      const s = await c.buyer('mq-retry');
      const q = await c.quoteOk(s, [cat.t1, cat.t2]);
      const o = CreateOrderResponse.parse((await c.order(s, q['quote_id'])).body);
      const secret = o.payment_intent_client_secret ?? '';
      expect(secret).not.toBe('');
      const row = await c.orderRow(o.order_id);
      const session = await post(s, `/api/v1/orders/${o.order_id}/payment-session`);
      expect(session.status, JSON.stringify(session.body)).toBe(200);
      expect(PaymentSessionResponse.parse(session.body)).toMatchObject({
        order_id: o.order_id,
        payment_intent_client_secret: secret,
        attempts: { failed_confirms_24h: 0, remaining: FAILED_CONFIRM_CAP },
      });

      await failConfirms(row.provider_payment_intent_id ?? '', 1);
      const declined = (await list(s)).orders[0];
      expect(declined).toMatchObject({
        order_id: o.order_id,
        status: 'PENDING_PAYMENT',
        payment_state: 'DECLINED',
        attempts: { failed_confirms_24h: 1, remaining: FAILED_CONFIRM_CAP - 1 },
      });
      const retry = PaymentSessionResponse.parse(
        (await post(s, `/api/v1/orders/${o.order_id}/payment-session`)).body,
      );
      expect(retry.payment_intent_client_secret).toBe(secret);
      expect(retry.attempts.failed_confirms_24h).toBe(1);
      expect(adminSql(`SELECT count(*) FROM commerce."order" WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '1',
      );

      // the second attempt succeeds on the same intent
      expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
      const paid = await post(s, `/api/v1/orders/${o.order_id}/payment-session`);
      expect([paid.status, paid.body['code']]).toEqual([409, 'STATE_CONFLICT']);

      // owner only, and a parent order has no card session of the student's
      const stranger = await c.buyer('mq-retry-other');
      expect((await post(stranger, `/api/v1/orders/${o.order_id}/payment-session`)).status).toBe(404);
      const pq = await c.quoteOk(stranger, [cat.t3, cat.t3b]);
      const link = ParentLinkResponse.parse((await parentLink(stranger, pq['quote_id'])).body);
      const notCard = await post(stranger, `/api/v1/orders/${link.order_id}/payment-session`);
      expect([notCard.status, notCard.body['code']]).toEqual([409, 'STATE_CONFLICT']);
    });

    it('a payment that is processing or has succeeded at the vendor is PAYMENT_IN_PROGRESS, never a new session', async () => {
      const s = await c.buyer('mq-session-busy');
      const o = CreateOrderResponse.parse(
        (await c.order(s, (await c.quoteOk(s, [cat.t1, cat.t2]))['quote_id'])).body,
      );
      const intent = (await c.orderRow(o.order_id)).provider_payment_intent_id ?? '';
      fake().confirm(intent, { outcome: 'succeeded' });
      const busy = await post(s, `/api/v1/orders/${o.order_id}/payment-session`);
      expect([busy.status, busy.body['code']]).toEqual([409, 'PAYMENT_IN_PROGRESS']);
    });

    it(`at ${String(FAILED_CONFIRM_CAP)} failed confirmations in 24 h the PaymentIntent is cancelled and the order closes (ATTEMPTS_EXHAUSTED); ${String(FAILED_CONFIRM_CAP - 1)} do not; further attempts of the applicant are refused 429 with Retry-After; failures older than 24 h and other applicants do not count`, async () => {
      const s = await c.buyer('mq-cap');
      const o = CreateOrderResponse.parse(
        (await c.order(s, (await c.quoteOk(s, [cat.t1, cat.t2]))['quote_id'])).body,
      );
      const intent = (await c.orderRow(o.order_id)).provider_payment_intent_id ?? '';
      await failConfirms(intent, FAILED_CONFIRM_CAP - 1);
      await c.settle();
      expect((await c.orderRow(o.order_id)).status, 'one below the cap the order is still payable').toBe(
        'PENDING_PAYMENT',
      );
      const near = PaymentSessionResponse.parse(
        (await post(s, `/api/v1/orders/${o.order_id}/payment-session`)).body,
      );
      expect(near.attempts).toEqual({
        failed_confirms_24h: FAILED_CONFIRM_CAP - 1,
        max_failed_confirms_24h: FAILED_CONFIRM_CAP,
        remaining: 1,
      });

      await failConfirms(intent, 1);
      await c.settle();
      const closed = await c.orderRow(o.order_id);
      expect([closed.status, closed.close_reason]).toEqual(['CANCELLED', 'ATTEMPTS_EXHAUSTED']);
      expect((await fake().retrievePaymentFacts(intent)).status).toBe('canceled');
      expect(adminSql(`SELECT count(*) FROM commerce.order_hold WHERE order_id = '${o.order_id}'`)).toBe('0');
      const listed = (await list(s)).orders;
      expect(listed.every((x) => x.status !== 'CANCELLED')).toBe(true);
      const read = OrderRead.parse((await get(s, `/api/v1/orders/${o.order_id}`)).body);
      expect(read).toMatchObject({
        status: 'CANCELLED',
        close_reason: 'ATTEMPTS_EXHAUSTED',
        payment_state: 'CLOSED',
      });

      // every way to start another payment is refused with the stable code and a Retry-After
      const q = await c.quoteOk(s, [cat.t1, cat.t2]);
      const again = await c.order(s, q['quote_id']);
      expect([again.status, again.body['code']]).toEqual([429, 'PAYMENT_ATTEMPTS_EXHAUSTED']);
      expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(Number(again.headers.get('retry-after'))).toBeLessThanOrEqual(24 * 3600);
      const viaParent = await parentLink(s, q['quote_id']);
      expect([viaParent.status, viaParent.body['code']]).toEqual([429, 'PAYMENT_ATTEMPTS_EXHAUSTED']);
      const session = await post(s, `/api/v1/orders/${o.order_id}/payment-session`);
      expect([session.status, session.body['code']]).toEqual([429, 'PAYMENT_ATTEMPTS_EXHAUSTED']);
      expect(adminSql(`SELECT count(*) FROM commerce."order" WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '1',
      );

      // controls: another applicant is unaffected; once the failures are older than 24 h the applicant may pay again
      const other = await c.buyer('mq-cap-other');
      expect((await c.order(other, (await c.quoteOk(other, [cat.t1, cat.t2]))['quote_id'])).status).toBe(201);
      adminSql(
        `UPDATE commerce.stripe_event SET received_at = now() - interval '25 hours' WHERE event_type = 'payment_intent.payment_failed' AND payload_allowlisted ->> 'payment_intent' = '${intent}'`,
      );
      const later = await c.order(s, (await c.quoteOk(s, [cat.t1, cat.t2]))['quote_id']);
      expect(later.status, JSON.stringify(later.body)).toBe(201);
    });
  });
});
