import { seedRefundObligations } from './support/refund-approval.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { conversationIdFor } from '@prometheus/infra-adapters/local';
import { KyselyIdentityStore } from '../src/modules/identity/index.js';
import { KyselyOrderStore } from '../src/modules/commerce/infra/kysely-order-store.js';
import {
  FieldDigester,
  KyselyComplianceStore,
  verifyComplianceChains,
} from '../src/modules/compliance/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents, voiceIt } from './support/voice-it.js';

const MIN = 60_000;

/**
 * [T4-G6][U-2][M-p][M-k][Counsel #4] Pre-merge rulings of the M-C review (TECH_CONSULT-7 / -8): the refused deletion keeps the
 * closes of D2, the typed `blocked_reason`, the late refusal after the hooks, the DSR clock (start / page / resolve), the
 * flag enforcement of T-CREATE and checkout, the quote-vs-D3b race and the orphan credit reservation.
 */
describe('[T4-G6][U-2] erasure pre-merge rulings', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      FOUNDING_BETA_ENABLED: 'false',
      VOICE_WEBHOOK_AWAIT_MS: '15000',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const v = voiceIt(() => h);
  const db = () => h.runtime.db;
  const eraser = () => h.runtime.commerce.eraser;
  const identity = () => new KyselyIdentityStore(db(), createUuidV7Generator(systemClock));
  const erase = (applicantId: string) =>
    eraser().finalize(applicantId, (trx) => identity().eraseIn(trx, applicantId));
  const del = (s: Session) =>
    call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });

  const applicantExists = async (id: string) =>
    (await db().selectFrom('identity.applicant').select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined;
  const clockOf = async (id: string) =>
    (
      await db()
        .selectFrom('identity.applicant')
        .select(['deletion_requested_at', 'first_deletion_requested_at'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).first_deletion_requested_at;
  const paidAccount = async (tag: string, items = [cat.t2, cat.t3]) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, items);
    await c.pay(intentId);
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    return { s, orderId, intentId };
  };
  const seedObligation = (
    orderId: string,
    kind: string,
    status: string,
    over: { readonly dispute?: string; readonly age?: string } = {},
  ) =>
    kind === 'FULL_REFUND'
      ? seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId }, [
          {
            kind: 'FULL_REFUND',
            paymentIntentId: `pi_testkit_${randomUUID().replaceAll('-', '')}`,
            status: status as 'MANUAL_PAYOUT_REQUIRED',
            after: { created_at: `now() - interval '${over.age ?? '0 days'}'` },
          },
        ])
      : adminSql(
          `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, created_at)
       VALUES ('${randomUUID()}', '${kind}:${randomUUID()}', '${kind}', '${orderId}', 'TEST', '${status}',
               ${over.dispute === undefined ? 'NULL' : `'${over.dispute}'`}, now() - interval '${over.age ?? '0 days'}')`,
        );
  const setObligations = (orderId: string, kind: string, status: string) =>
    adminSql(
      `UPDATE commerce.settlement_obligation SET status = '${status}' WHERE order_id = '${orderId}' AND kind = '${kind}'`,
    );
  const workflows = (id: string) =>
    Number(adminSql(`SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid = '${id}'`));

  // ---- Q1: a refused U-2 keeps what D2 closed -------------------------------------------------------------------------

  it('[CONSULT-7 Q1][M-p] a refused deletion leaves the order D2 closed CANCELLED (the CLOSE_ORDER stays alive); the audit does not reopen it', async () => {
    const a = await paidAccount('q1', [cat.t2, cat.t3]);
    const b = await c.placeOrder(a.s, [cat.t1, cat.t3b]);
    expect((await c.orderRow(b.orderId)).status).toBe('PENDING_PAYMENT');
    seedObligation(a.orderId, 'FULL_REFUND', 'MANUAL_PAYOUT_REQUIRED');

    const r = await del(a.s);
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body).toMatchObject({
      code: 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT',
      blocked_reason: 'MANUAL_REFUND_PENDING',
    });
    await c.settle(); // a drive tick finishes the CLOSE_ORDER the refused deletion left behind
    const closed = await c.orderRow(b.orderId);
    expect(closed.status).toBe('CANCELLED');
    expect(closed.closed_at).not.toBeNull();
    const closes = (await c.obligations(b.orderId)).filter((o) => o.kind === 'CLOSE_ORDER');
    expect(closes.map((o) => o.status)).toEqual(['SUCCEEDED']);

    await h.runtime.commerce.audit.run(new Date(Date.now() + 11 * MIN)); // D-CLEAR withdraws the flag
    expect((await c.orderRow(b.orderId)).status).toBe('CANCELLED');
    expect(await applicantExists(a.s.applicantId)).toBe(true);
    expect(await clockOf(a.s.applicantId)).not.toBeNull();
  });

  // ---- (a) D3b refusal AFTER the destructive hooks ---------------------------------------------------------------------

  it('[CONSULT-7 a] a dispute that appears after D3a refuses D3b AFTER the hooks: 409 OPEN_PAYMENT_DISPUTE, account intact; the retry erases with ONE purge workflow and an undoubled tombstone', async () => {
    const { s, orderId } = await paidAccount('late-refusal');
    const session = await v.startVoice(s);
    const conversation = h.runtime.adapters.voiceFake.connect(session.token, 60);
    expect(conversation).toBe(conversationIdFor(session.token));
    const quota = await v.quota(s);
    const purgeId = `voice-vendor-purge:${session.sessionId}:u2`;
    const startedAt = new Date(Date.now() - 1000);

    const realPrepare = eraser().prepare.bind(eraser());
    const injected = vi.spyOn(eraser(), 'prepare').mockImplementation(async (id: string) => {
      await realPrepare(id);
      seedObligation(orderId, 'DISPUTE', 'PENDING', { dispute: 'needs_response' }); // a late dispute.created
    });
    try {
      const refused = await del(s);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body).toMatchObject({ blocked_reason: 'OPEN_PAYMENT_DISPUTE' });
    } finally {
      injected.mockRestore();
    }
    expect(await applicantExists(s.applicantId)).toBe(true);
    expect((await c.orderRow(orderId)).applicant_id).toBe(s.applicantId); // no applicant_id NULLed
    expect(workflows(purgeId)).toBe(1); // the hooks ran (their effect is idempotent, the account is not)

    setObligations(orderId, 'DISPUTE', 'SUCCEEDED');
    adminSql(
      `UPDATE commerce.settlement_obligation SET dispute_status = 'won' WHERE order_id = '${orderId}' AND kind = 'DISPUTE'`,
    );
    const retried = await del(s);
    expect(retried.status, JSON.stringify(retried.body)).toBe(204);
    expect(await applicantExists(s.applicantId)).toBe(false);
    expect(workflows(purgeId)).toBe(1); // same workflow id: not started twice
    const tombs = await sql<{ calls_used: number }>`
      SELECT calls_used FROM intake.quota_tombstone WHERE updated_at >= ${startedAt}`.execute(db());
    expect(tombs.rows.length).toBeGreaterThanOrEqual(1);
    for (const t of tombs.rows) expect(t.calls_used).toBe(quota.calls_used); // GREATEST, not a sum of two attempts
  });

  // ---- (b) a late dispute on an erased order ---------------------------------------------------------------------------

  it('[CONSULT-7 b][R-12] a late dispute update on an ERASED order (applicant NULL, > 120 d) is handled: T-DISPUTE SUCCEEDED, no credit, no PII, chains verify', async () => {
    const { s, orderId, intentId } = await paidAccount('late-dispute');
    const opened = c.fake().signedDispute(intentId, { status: 'warning_needs_response', amountCents: 1000n });
    expect((await c.webhook(opened)).status).toBe(200);
    await c.settle();
    adminSql(
      `UPDATE commerce.settlement_obligation SET created_at = now() - interval '121 days' WHERE order_id = '${orderId}' AND kind = 'DISPUTE'`,
    );
    expect((await del(s)).status).toBe(204);
    const erased = await c.orderRow(orderId);
    expect(erased).toMatchObject({ applicant_id: null, payer_email: null });
    const creditsBefore = await sql<{ n: string }>`
      SELECT count(*) AS n FROM commerce.credit_ledger WHERE order_id = ${orderId}::uuid`.execute(db());

    const closed = c.fake().signedDispute(intentId, {
      type: 'charge.dispute.closed',
      status: 'lost',
      disputeId: opened.disputeId,
      amountCents: 1000n,
    });
    expect((await c.webhook(closed)).status).toBe(200);
    await c.settle();
    const ob = await db()
      .selectFrom('commerce.settlement_obligation')
      .select(['status', 'dispute_status'])
      .where('dedupe_key', '=', `dispute:${opened.disputeId}`)
      .executeTakeFirstOrThrow();
    expect(ob).toMatchObject({ status: 'SUCCEEDED', dispute_status: 'lost' });
    expect(await c.orderRow(orderId)).toMatchObject({
      applicant_id: null,
      payer_email: null,
      guardian_email: null,
    });
    const creditsAfter = await sql<{ n: string }>`
      SELECT count(*) AS n FROM commerce.credit_ledger WHERE order_id = ${orderId}::uuid`.execute(db());
    expect(creditsAfter.rows[0]?.n).toBe(creditsBefore.rows[0]?.n);
    const digester = new FieldDigester(
      readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'compliance_digest_key'), 'utf8').trimEnd(),
    );
    const chains = await verifyComplianceChains(new KyselyComplianceStore(db(), digester), digester);
    expect(
      chains.every((x) => x.ok),
      JSON.stringify(chains),
    ).toBe(true);
  });

  // ---- DSR clock: start on any owed refund, page once -----------------------------------------------------------------

  it('[CONSULT-7 Extra] a young dispute AND an owed refund: 409 OPEN_PAYMENT_DISPUTE (precedence kept) but the DSR clock starts and day 21 escalates once', async () => {
    const { s, orderId } = await paidAccount('dsr-both');
    seedObligation(orderId, 'DISPUTE', 'SUCCEEDED', { dispute: 'needs_response' });
    seedObligation(orderId, 'FULL_REFUND', 'MANUAL_PAYOUT_REQUIRED');
    const events = captureEvents();
    try {
      const r = await del(s);
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body).toMatchObject({ blocked_reason: 'OPEN_PAYMENT_DISPUTE' });
      expect(await clockOf(s.applicantId)).not.toBeNull();
      expect(events.named('ACCOUNT_DELETE_BLOCKED_MANUAL_REFUND')).toHaveLength(1);
      adminSql(
        `UPDATE identity.applicant SET first_deletion_requested_at = now() - interval '21 days' WHERE id = '${s.applicantId}'`,
      );
      await h.runtime.commerce.audit.run(new Date());
      await h.runtime.commerce.audit.run(new Date());
      const esc = events
        .named('ACCOUNT_DELETE_DSR_ESCALATION')
        .filter((e) => e['applicantId'] === s.applicantId);
      expect(esc).toHaveLength(1);
    } finally {
      events.restore();
    }
  });

  it('[T5-G3][CONSULT-8 M-C-5] the P0 pages only when the clock newly starts: 3 refusals = 3x 409, ONE P0; after the request is withdrawn (delete-cancel), a new refusal pages again', async () => {
    const { s, orderId } = await paidAccount('dsr-once');
    seedObligation(orderId, 'FULL_REFUND', 'MANUAL_PAYOUT_REQUIRED');
    const events = captureEvents();
    try {
      for (let i = 0; i < 3; i += 1) expect((await del(s)).status).toBe(409);
      expect(events.named('ACCOUNT_DELETE_BLOCKED_MANUAL_REFUND')).toHaveLength(1);
      const infos = events.named('ACCOUNT_DELETE_REFUSED').filter((e) => e['applicantId'] === s.applicantId);
      expect(infos).toHaveLength(2);
      expect(infos[0]).toMatchObject({ reason: 'MANUAL_REFUND_PENDING', severity: 'P3' });
      // U-T4-1: the audit no longer resets the clock; the data subject withdraws the paused request with one tap
      expect(await clockOf(s.applicantId)).not.toBeNull();
      const cancel = await call(h, 'POST', '/api/v1/account/delete-cancel', {
        token: s.accessToken,
        idem: true,
      });
      expect(cancel.status).toBe(200);
      expect(cancel.body['cancelled']).toBe(true);
      expect(await clockOf(s.applicantId)).toBeNull();
      expect((await del(s)).status).toBe(409);
      expect(events.named('ACCOUNT_DELETE_BLOCKED_MANUAL_REFUND')).toHaveLength(2);
    } finally {
      events.restore();
    }
  });

  it('[T5-G3][CONSULT-8 M-C-3][U-T4-1] a blocked erasure whose block clears is EXECUTED by the sweep, with a P1 ACCOUNT_DELETE_BLOCK_RESOLVED exactly once; a quote withdrawal stays silent', async () => {
    const { s, orderId } = await paidAccount('resolved');
    seedObligation(orderId, 'FULL_REFUND', 'MANUAL_PAYOUT_REQUIRED');
    expect((await del(s)).status).toBe(409);
    adminSql(
      `UPDATE identity.applicant SET first_deletion_requested_at = now() - interval '25 days' WHERE id = '${s.applicantId}'`,
    );
    // still blocked: the sweep leaves it alone
    const events = captureEvents();
    try {
      await h.runtime.profile.autoErasePending(); // other paused applicants of this file may clear: only OURS is asserted
      const mine = () =>
        events.named('ACCOUNT_DELETE_BLOCK_RESOLVED').filter((e) => e['applicantId'] === s.applicantId);
      expect(mine()).toHaveLength(0);
      expect(
        await h.runtime.db
          .selectFrom('identity.applicant')
          .select('id')
          .where('id', '=', s.applicantId)
          .execute(),
      ).toHaveLength(1);
      setObligations(orderId, 'FULL_REFUND', 'SUCCEEDED');
      const report = await h.runtime.profile.autoErasePending();
      expect(report.erased).toBeGreaterThanOrEqual(1);
      expect(report.failed).toBe(0);
      expect(mine()).toHaveLength(1);
      expect(mine()[0]).toMatchObject({ severity: 'P1', daysOpen: 25 });
      expect(typeof mine()[0]?.['firstRequestedAt']).toBe('string');
      // the request was executed in full: the applicant is gone, a second pass finds nothing
      expect(
        await h.runtime.db
          .selectFrom('identity.applicant')
          .select('id')
          .where('id', '=', s.applicantId)
          .execute(),
      ).toEqual([]);
      await h.runtime.profile.autoErasePending();
      expect(mine()).toHaveLength(1);

      // withdrawal by shopping: quote clears the clock in insertQuote, no resolution event, nothing erased
      const w = await paidAccount('withdrawn');
      seedObligation(w.orderId, 'FULL_REFUND', 'MANUAL_PAYOUT_REQUIRED');
      expect((await del(w.s)).status).toBe(409);
      expect(await clockOf(w.s.applicantId)).not.toBeNull();
      await c.quoteOk(w.s, [cat.t1, cat.t3b]);
      expect(await clockOf(w.s.applicantId)).toBeNull();
      setObligations(w.orderId, 'FULL_REFUND', 'SUCCEEDED');
      await h.runtime.profile.autoErasePending();
      expect(
        events.named('ACCOUNT_DELETE_BLOCK_RESOLVED').filter((e) => e['applicantId'] === w.s.applicantId),
      ).toHaveLength(0);
      expect(
        await h.runtime.db
          .selectFrom('identity.applicant')
          .select('id')
          .where('id', '=', w.s.applicantId)
          .execute(),
      ).toHaveLength(1);
    } finally {
      events.restore();
    }
  });

  // ---- M-C-4: the flag stops new orders and checkouts; a quote racing D3b ---------------------------------------------

  it('[CONSULT-8 M-C-4] while deletion_requested_at is set /pay/checkout and T-CREATE refuse (positive control: the same checkout succeeds unflagged)', async () => {
    const a = await c.buyer('flag-create');
    const q = await c.quoteOk(a, [cat.t2, cat.t3]);
    const parentQuote = await c.quoteOk(a, [cat.t1, cat.t3b]);
    const link = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: a.accessToken,
      idem: true,
      body: { quote_id: parentQuote['quote_id'] },
    });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const token = String(link.body['share_url']).split('#')[1] ?? '';
    const orderId = String(link.body['order_id']);
    const setFlag = (on: boolean) =>
      adminSql(
        `UPDATE identity.applicant SET deletion_requested_at = ${on ? 'now()' : 'NULL'} WHERE id = '${a.applicantId}'`,
      );
    const payCheckout = () =>
      call(h, 'POST', '/api/v1/pay/checkout', {
        body: {
          token,
          locale: 'en',
          priced_sha256: parentQuote['priced_sha256'],
          attestations: attestations('en'),
          idempotency_key: randomUUID(),
        },
        headers: { 'x-test-ip-country': 'AZ' },
      });

    setFlag(true);
    const refused = await payCheckout();
    expect({ status: refused.status, code: refused.body['code'] }, JSON.stringify(refused.body)).toEqual({
      status: 409,
      code: 'STATE_CONFLICT',
    });
    expect((await c.orderRow(orderId)).provider_payment_intent_id).toBeNull(); // no PaymentIntent for a flagged account

    // positive control: the very same request succeeds once the flag is withdrawn (the refusal above is the flag's doing)
    setFlag(false);
    const ok = await payCheckout();
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await c.orderRow(orderId)).provider_payment_intent_id).not.toBeNull();

    // T-CREATE is refused too (it first supersedes the open order, CART_EDIT, as for any new order attempt)
    setFlag(true);
    const created = await c.order(a, q['quote_id']);
    expect({ status: created.status, code: created.body['code'] }, JSON.stringify(created.body)).toEqual({
      status: 409,
      code: 'STATE_CONFLICT',
    });
  });

  it('[CONSULT-8 M-C-4][barrier] POST /cart/quote racing D3b: the insert hits the erased applicant (FK 23503) and is a 401 problem+json, not a 500', async () => {
    const s = await c.buyer('quote-race');
    await c.eligible(s.applicantId, [cat.t2, cat.t3]);
    await eraser().prepare(s.applicantId); // D1
    const barrier = vi.spyOn(KyselyOrderStore.prototype, 'insertQuote');
    barrier.mockImplementation(async function (this: KyselyOrderStore, ...a) {
      barrier.mockRestore(); // the real insert runs below
      expect(await erase(s.applicantId)).toBe(true); // D3b commits between the session check and the quote insert
      return this.insertQuote(...a);
    });
    try {
      const r = await call(h, 'POST', '/api/v1/cart/quote', {
        token: s.accessToken,
        idem: true,
        body: { items: [cat.t2, cat.t3] },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(401);
      expect(r.headers.get('content-type')).toContain('application/problem+json');
      expect(r.body['code']).toBe('UNAUTHENTICATED');
    } finally {
      barrier.mockRestore();
    }
    expect(await applicantExists(s.applicantId)).toBe(false);
  });

  // ---- M-C-7: a credit RESERVED that nothing explains ------------------------------------------------------------------

  it('[CONSULT-8 M-C-7] a RESERVED credit head with no open order or obligation: 409 SETTLEMENT_IN_FLIGHT and exactly one P1 naming the head', async () => {
    const s = await c.buyer('orphan-reservation');
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const closeId = await h.runtime.commerce.orders.requestClose(orderId, 'OPS');
    if (closeId !== undefined) await h.runtime.commerce.driver.kick(closeId);
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('CANCELLED');
    // the reservation a lost release left behind: RESERVED against a CANCELLED order, no obligation open
    const head = await c.earn(s.applicantId, 'SWAP_CREDIT', 1500);
    await sql`SELECT commerce.credit_reserve(${head}::uuid, ${randomUUID()}::uuid, ${randomUUID()}::uuid, 1500::bigint, ${orderId}::uuid)`.execute(
      db(),
    );
    const reserved = (await c.heads(s.applicantId)).find((x) => x.status === 'RESERVED');
    expect(reserved).toBeDefined();
    const events = captureEvents();
    try {
      const r = await del(s);
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body).toMatchObject({ blocked_reason: 'SETTLEMENT_IN_FLIGHT' });
      expect(r.headers.get('retry-after')).toBe('900');
      const p1 = events.named('ACCOUNT_DELETE_ORPHAN_CREDIT_RESERVATION');
      expect(p1).toHaveLength(1);
      expect(p1[0]).toMatchObject({
        severity: 'P1',
        applicantId: s.applicantId,
        reservedHeadId: reserved?.id,
      });
    } finally {
      events.restore();
    }
    expect(await applicantExists(s.applicantId)).toBe(true);
  });
});
