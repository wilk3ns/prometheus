import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSuperuserSessions } from '@prometheus/db/testing';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';
import { openHarness, type Harness } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { as, functionBefore } from './support/session-as.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T4-G6][R-10][consult-2 Q3] typed Stripe refund outcomes and the obligation transition of each row: status, reason
 * code, presence of the payer mail key and the P0 event, through stripe-fake failure injection.
 */
describe('[T4-G6] refund machine: typed vendor outcomes', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  /** A FAILED (price mismatch) order whose FULL_REFUND is created under the scripted vendor behaviour. */
  const refunding = async (tag: string, script: () => void) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    // earlier tests leave open refunds behind: the approval drain below must spend the script on THIS order's refund only
    adminSql(
      `UPDATE apps.due_timer SET run_at = now() + interval '1 day' WHERE kind = 'COMMERCE_DRIVE' AND fired_at IS NULL`,
    );
    c.fake().tamper(intentId, { amountCents: 100n, pricedSha256: '0'.repeat(64) });
    script();
    const events = captureEvents();
    try {
      await c.pay(intentId);
      await c.approveRefunds();
    } finally {
      events.restore();
    }
    const ob = async () => (await c.obligations(orderId)).find((o) => o.kind === 'FULL_REFUND');
    const mail = async () =>
      (await c.obligations(orderId)).filter((o) => o.dedupe_key.startsWith('mail:manual:')).length;
    return { orderId, ob, mail, events };
  };

  it('TRANSIENT (connection error): stays PENDING, counts the failure', async () => {
    const r = await refunding('q3-transient', () => c.fake().failNextRefunds(['error']));
    expect((await r.ob())?.status).toBe('PENDING');
    expect((await r.ob())?.consecutive_failures).toBe(1);
  });

  it('ACCOUNT-WIDE (api_key_expired): re-armed, never MANUAL, one P0 PAYMENT_PROVIDER_ACCOUNT_BLOCKED', async () => {
    const r = await refunding('q3-account', () =>
      c.fake().failNextRefunds([{ stripe: { type: 'authentication_error', code: 'api_key_expired' } }]),
    );
    expect((await r.ob())?.status).toBe('PENDING');
    expect(r.events.named('PAYMENT_PROVIDER_ACCOUNT_BLOCKED')).toHaveLength(1);
  });

  it('DISPUTED (charge_disputed): MANUAL BLOCKED_BY_DISPUTE, P0, no payer mail', async () => {
    const r = await refunding('q3-disputed', () =>
      c.fake().failNextRefunds([{ stripe: { type: 'invalid_request_error', code: 'charge_disputed' } }]),
    );
    expect(await r.ob()).toMatchObject({
      status: 'MANUAL_PAYOUT_REQUIRED',
      reason_code: 'BLOCKED_BY_DISPUTE',
    });
    expect(await r.mail()).toBe(0);
  });

  it('ALREADY_DONE: first re-armed with STATE_CHANGED:<code>, the same code again after the re-read -> MANUAL VENDOR_REJECTED', async () => {
    const e = { stripe: { type: 'invalid_request_error', code: 'charge_already_refunded' } } as const;
    const r = await refunding('q3-already', () => c.fake().failNextRefunds([e, e]));
    expect(await r.ob()).toMatchObject({
      status: 'PENDING',
      last_error: 'STATE_CHANGED:charge_already_refunded',
    });
    await c.makeDue((await r.ob())?.id);
    await c.settle();
    expect(await r.ob()).toMatchObject({ status: 'MANUAL_PAYOUT_REQUIRED', reason_code: 'VENDOR_REJECTED' });
    expect(await r.mail()).toBe(0);
  });

  it('IDEMPOTENCY error and any other invalid request: MANUAL VENDOR_REJECTED, P0, no payer mail', async () => {
    for (const [tag, stripe] of [
      ['q3-idem', { type: 'idempotency_error' }],
      ['q3-invalid', { type: 'invalid_request_error', code: 'amount_too_small' }],
      ['q3-card', { type: 'card_error', code: 'card_declined' }],
    ] as const) {
      const r = await refunding(tag, () => c.fake().failNextRefunds([{ stripe }]));
      expect(await r.ob(), tag).toMatchObject({
        status: 'MANUAL_PAYOUT_REQUIRED',
        reason_code: 'VENDOR_REJECTED',
      });
      expect(await r.mail(), tag).toBe(0);
      expect(r.events.named('PAYMENT_REFUND_PERMANENTLY_FAILED'), tag).toHaveLength(1);
    }
  });

  it('async failure (refund.status failed + failure_reason): MANUAL VENDOR_FAILED:<reason> WITH the payer mail', async () => {
    const r = await refunding('q3-failed', () => {
      c.fake().setNextRefundStatus('failed');
      c.fake().setNextRefundFailureReason('expired_or_canceled_card');
    });
    c.fake().setNextRefundStatus('succeeded');
    c.fake().setNextRefundFailureReason(undefined);
    expect(await r.ob()).toMatchObject({
      status: 'MANUAL_PAYOUT_REQUIRED',
      reason_code: 'VENDOR_FAILED:expired_or_canceled_card',
    });
    expect(await r.mail()).toBe(1);
  });

  it('[T8 R5 C2-H1] the ops-api login cannot queue the payer mail of a refund that is still open, not even with a step-up for it, so the mail of the core goes out; FAILING CONTROL: the fence of 0042 lets it take the key', async () => {
    const s = await c.buyer('q3-suppress');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    adminSql(
      `UPDATE apps.due_timer SET run_at = now() + interval '1 day' WHERE kind = 'COMMERCE_DRIVE' AND fired_at IS NULL`,
    );
    c.fake().tamper(intentId, { amountCents: 100n, pricedSha256: '0'.repeat(64) });
    c.fake().setNextRefundStatus('failed');
    c.fake().setNextRefundFailureReason('expired_or_canceled_card');
    await c.pay(intentId);
    const refund = (await c.obligations(orderId)).find((o) => o.kind === 'FULL_REFUND');
    if (refund === undefined) throw new Error('no refund');
    const mailKey = `mail:manual:${refund.id}`;
    const admin = randomUUID();
    const rows = `INSERT INTO ops.admin_user (id, email, display_name, role, status) VALUES ('${admin}', '${admin}@it.example.eu', 'IT', 'SUPER_ADMIN', 'ACTIVE');
      INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
        VALUES ('${sha256Hex(admin)}', '${admin}', 'STEP_UP', 'OPS_MAIL_RESEND', '${payloadSha256({ source_obligation_id: refund.id, template: 'manual' })}', now() + interval '60 seconds', now())`;
    const squat = `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status)
      VALUES (gen_random_uuid(), '${mailKey}', 'SEND_RECEIPT', '${orderId}', '${intentId}', 'MANUAL_PAYOUT', 'PENDING')`;
    await withSuperuserSessions(1, async ([session]) => {
      if (session === undefined) throw new Error('no session');
      expect(await as(session, 'ops_api_server', squat, { rows })).toBe('42501 OBLIGATION_ROW_FORBIDDEN');
      const setup = functionBefore('2026122400043', 'commerce.guard_so_ops_insert');
      expect(await as(session, 'ops_api_server', squat, { rows, setup })).toBe('ACCEPTED');
    });
    await c.approveRefunds();
    c.fake().setNextRefundStatus('succeeded');
    c.fake().setNextRefundFailureReason(undefined);
    const after = await c.obligations(orderId);
    expect(after.find((o) => o.id === refund.id)?.status).toBe('MANUAL_PAYOUT_REQUIRED');
    expect(after.filter((o) => o.dedupe_key === mailKey)).toHaveLength(1);
  });
});
