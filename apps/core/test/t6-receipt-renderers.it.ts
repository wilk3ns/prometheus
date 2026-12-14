import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { asTxScope, runTx } from '@prometheus/db';
import { RECEIPT_TEMPLATE_KEYS, receiptRenderers } from '../src/modules/commerce/index.js';
import { TemplateRegistry } from '../src/modules/msg/index.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-A1c][TC-26 section 1][VOS55] the commerce receipt renderers on the real outbox: the receipt is what was true at payment (`src_sha256`
 * pins the PII-free source), a changed source FAILS the row loudly (P1) instead of sending other bytes, a sealed address never outlives
 * its source (GONE), and a retry sends the very same bytes.
 */
describe('[T6-M-A1c][TC-26] receipt renderers: drift, GONE and byte-identical retries', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    adminSql(
      `UPDATE msg.outbox SET status = 'FAILED', next_attempt_at = NULL, recipient_override_ciphertext = NULL, last_error_code = 'IT_CLEANUP'
        WHERE idempotency_key LIKE 'receipt:%' AND status IN ('QUEUED','SENDING','BOUNCED_SOFT')`,
    );
    await h?.close();
  });
  const c = commerceIt(() => h);

  /** A paid order whose receipt rows are enqueued (the obligation settled) and NOT yet dispatched. */
  const enqueued = async (tag: string, parent = false) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const payer = `payer-${randomUUID().slice(0, 8)}@example.test`;
    if (parent)
      adminSql(
        `UPDATE commerce.order SET paid_by_role = 'PARENT', payer_email = '${payer}' WHERE id = '${orderId}'`,
      );
    expect(await c.payStatus(intentId)).toBe('PAID');
    await c.settle();
    const rows = (): string[] =>
      adminSql(
        `SELECT recipient_role || '|' || status || '|' || coalesce(last_error_code, '') FROM msg.outbox WHERE order_id = '${orderId}' AND template_key = 'receipt.vos55' ORDER BY recipient_role`,
      )
        .split('\n')
        .filter((l) => l !== '');
    return { orderId, payer, rows };
  };
  const dispatch = async (orderId: string, keyPrefix = `receipt:${orderId}:`) => {
    const transport = h.runtime.adapters.mail;
    const original = transport.send.bind(transport);
    const mails: Array<{ to: string; subject: string; html: string }> = [];
    const send = vi.spyOn(transport, 'send').mockImplementation((m) => {
      if (m.idempotencyKey.startsWith(keyPrefix)) mails.push(m);
      return original(m);
    });
    try {
      await c.flushMail();
    } finally {
      send.mockRestore();
    }
    return mails;
  };
  const tickets = (orderId: string): string =>
    adminSql(
      `SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'EMAIL_ROW_FAILED' AND summary_struct->>'orderId' = '${orderId}'`,
    );

  it('boot check: the registry built from receiptRenderers covers every receipt.* key (control: an empty registry does not, and names the keys)', () => {
    const registry = new TemplateRegistry(
      receiptRenderers({ db: h.runtime.db, appPublicOrigin: 'https://app.example.test' }),
    );
    expect(() => registry.assertCovers(RECEIPT_TEMPLATE_KEYS)).not.toThrow();
    for (const key of RECEIPT_TEMPLATE_KEYS) expect(registry.isKnown(key), key).toBe(true);
    expect(registry.isKnown('receipt.not_a_template')).toBe(false);
    expect(() => new TemplateRegistry().assertCovers(RECEIPT_TEMPLATE_KEYS)).toThrow(/receipt\.vos55/);
    // the keys whose permanent bounce is a P1 of its own (T4 ORDER_MAIL_BOUNCED parity): the order mails and the Scenario A outcomes, not the receipt
    const p1 = RECEIPT_TEMPLATE_KEYS.filter((k) => registry.rendererFor(k)?.p1OnBounce.includes(k));
    expect(p1.sort()).toEqual(
      [
        'receipt.order_failed_refund',
        'receipt.order_foreign_refund',
        'receipt.order_manual_payout',
        'receipt.outcome_card_refund',
        'receipt.outcome_swap_credit',
      ].sort(),
    );
  });

  it('CONTROL: an untouched order sends the receipt (the payload pins the source hash, no address in it)', async () => {
    const o = await enqueued('tc26-ok');
    const payload = adminSql(
      `SELECT payload_json::text FROM msg.outbox WHERE order_id = '${o.orderId}' AND template_key = 'receipt.vos55'`,
    );
    expect(JSON.parse(payload)).toEqual({ src_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const mails = await dispatch(o.orderId);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.html).toContain('#');
    expect(tickets(o.orderId)).toBe('0');
  });

  it('DRIFT: the receipt facts change after the enqueue -> the row FAILS as RENDER_SOURCE_CHANGED, nothing is sent, ONE P1 ticket', async () => {
    const o = await enqueued('tc26-drift');
    // the order's receipt source is immutable once paid (0018 C-4), so the drift is simulated on the promise side: the hash the outbox row
    // recorded at enqueue no longer matches what the order says (the same fact the renderer detects when the source moves)
    adminSql(
      `UPDATE msg.outbox SET payload_json = jsonb_set(payload_json, '{src_sha256}', to_jsonb(repeat('0', 64))) WHERE order_id = '${o.orderId}' AND template_key = 'receipt.vos55'`,
    );
    const mails = await dispatch(o.orderId);
    expect(mails).toEqual([]);
    expect(o.rows()).toEqual(['APPLICANT|FAILED|RENDER_SOURCE_CHANGED']);
    expect(tickets(o.orderId)).toBe('1');
    expect(adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = 'receipt:${o.orderId}'`)).toBe(
      'DELIVERY_BOUNCED_PORTAL_FALLBACK',
    );
  });

  it('GONE: the payer address is erased between enqueue and send -> the PAYER row FAILS as SOURCE_ERASED and is never sent; the applicant row still goes out', async () => {
    const o = await enqueued('tc26-gone', true);
    expect(o.rows()).toEqual(['APPLICANT|QUEUED|', 'PAYER|QUEUED|']);
    adminSql(`UPDATE commerce.order SET payer_email = NULL WHERE id = '${o.orderId}'`);
    const mails = await dispatch(o.orderId);
    expect(mails.map((m) => m.to)).not.toContain(o.payer);
    expect(mails).toHaveLength(1);
    expect(o.rows()).toEqual(['APPLICANT|SENT|', 'PAYER|FAILED|SOURCE_ERASED']);
    expect(
      adminSql(
        `SELECT count(*) FROM msg.outbox WHERE order_id = '${o.orderId}' AND recipient_override_ciphertext IS NOT NULL`,
      ),
    ).toBe('0');
  });

  it('RETRY SENDS THE SAME BYTES: a transient failure then success delivers a body identical to the first attempt (the renderer is pure)', async () => {
    const o = await enqueued('tc26-bytes');
    const transport = h.runtime.adapters.mail;
    const attempts: Array<{ subject: string; html: string }> = [];
    let first = true;
    const original = transport.send.bind(transport);
    const send = vi.spyOn(transport, 'send').mockImplementation((m) => {
      if (!m.idempotencyKey.startsWith(`receipt:${o.orderId}:`)) return original(m);
      attempts.push({ subject: m.subject, html: m.html });
      if (first) {
        first = false;
        return Promise.reject(new Error('transient'));
      }
      return original(m);
    });
    try {
      await c.flushMail();
      adminSql(
        `UPDATE msg.outbox SET next_attempt_at = now() - interval '1 minute' WHERE order_id = '${o.orderId}' AND status = 'QUEUED'`,
      );
      await c.flushMail();
    } finally {
      send.mockRestore();
    }
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
  });

  it('[F-3] the waived-delta mail prints the names pinned in its payload; the renderer never reads the wiki (the names below exist in no catalogue)', async () => {
    const s = await c.buyer('tc26-pin');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect(await c.payStatus(intentId)).toBe('PAID');
    await c.settle();
    const key = `it-waived:${randomUUID()}`;
    const email = adminSql(`SELECT personal_email FROM identity.applicant WHERE id = '${s.applicantId}'`);
    await runTx(h.runtime.db, 'DEFAULT', (trx) =>
      h.runtime.msg.enqueuer.enqueueIn(asTxScope(trx), {
        idempotencyKey: key,
        applicantId: s.applicantId,
        orderId,
        recipient: { role: 'APPLICANT', email },
        channel: 'EMAIL',
        purpose: 'TRANSACTIONAL',
        templateKey: 'receipt.swap_delta_waived',
        locale: 'en',
        payload: { university_name: 'Pinned University', program_name: 'Pinned Programme' },
      }),
    );
    const mails = await dispatch(orderId, key);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.html).toContain('Pinned University');
    expect(mails[0]?.html).toContain('Pinned Programme');
    // CONTROL: a payload key the template does not take (the old `order_item_id`) is refused at enqueue
    await expect(
      runTx(h.runtime.db, 'DEFAULT', (trx) =>
        h.runtime.msg.enqueuer.enqueueIn(asTxScope(trx), {
          idempotencyKey: `${key}:old`,
          applicantId: s.applicantId,
          orderId,
          recipient: { role: 'APPLICANT', email },
          channel: 'EMAIL',
          purpose: 'TRANSACTIONAL',
          templateKey: 'receipt.swap_delta_waived',
          locale: 'en',
          payload: { order_item_id: randomUUID() },
        }),
      ),
    ).rejects.toThrow(/does not take a payload key order_item_id/);
  });

  it('[F-1] a paid order with no address to mail settles NO_RECIPIENT and raises ONE P1 RECEIPT_NO_RECIPIENT with the settlement; CONTROL: an ordinary order raises none', async () => {
    const ordinary = await enqueued('tc26-has-rcpt');
    const s = await c.buyer('tc26-no-rcpt');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect(await c.payStatus(intentId)).toBe('PAID');
    await c.settle();
    const queued = adminSql(`SELECT count(*) FROM msg.outbox WHERE order_id = '${orderId}'`);
    // the account is gone (U-2 nulls the order's applicant and addresses) before a second receipt obligation of the order runs
    adminSql(`UPDATE commerce.order SET applicant_id = NULL WHERE id = '${orderId}'`);
    // the order's receipt obligation runs again (a re-drive): re-open it with its timer
    const obligationId = adminSql(
      `SELECT id FROM commerce.settlement_obligation WHERE order_id = '${orderId}' AND kind = 'SEND_RECEIPT' AND reason_code = 'ENQUEUED'`,
    );
    adminSql(
      `UPDATE commerce.settlement_obligation SET status = 'PENDING', reason_code = 'VOS55' WHERE id = '${obligationId}'`,
    );
    adminSql(
      `UPDATE apps.due_timer SET fired_at = NULL, run_at = now() WHERE kind = 'COMMERCE_DRIVE' AND target_id = '${obligationId}'`,
    );
    await c.settle();
    const count = (id: string): string =>
      adminSql(
        `SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'RECEIPT_NO_RECIPIENT' AND dedupe_key = 'RECEIPT_NO_RECIPIENT:${id}'`,
      );
    expect(
      adminSql(
        `SELECT status || '|' || reason_code FROM commerce.settlement_obligation WHERE id = '${obligationId}'`,
      ),
    ).toBe('SUCCEEDED|NO_RECIPIENT');
    expect(count(orderId)).toBe('1');
    expect(adminSql(`SELECT count(*) FROM msg.outbox WHERE order_id = '${orderId}'`)).toBe(queued);
    expect(count(ordinary.orderId)).toBe('0');
    adminSql(`DELETE FROM ops.discrepancy_ticket WHERE dedupe_key = 'RECEIPT_NO_RECIPIENT:${orderId}'`);
  });
});
