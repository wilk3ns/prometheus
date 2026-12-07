import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MailDeliveryError } from '@prometheus/infra-ports';
import { captureEvents } from './support/voice-it.js';
import { openHarness, type Harness } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** [T4-G6][M-l][consult-2 Q2] VOS55 receipt: permanent recipient bounce -> portal fallback; our outage stays PENDING. */
describe('[T4-G6] VOS55 receipt bounce handling', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  const paidWithMail = async (tag: string, failure: Error) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const send = vi.spyOn(h.runtime.adapters.mail, 'send').mockRejectedValue(failure);
    try {
      expect(await c.payStatus(intentId)).toBe('PAID');
      await c.settle();
    } finally {
      send.mockRestore();
    }
    const receipt = (await c.obligations(orderId)).find(
      (o) => o.kind === 'SEND_RECEIPT' && o.dedupe_key.startsWith('mail:vos55:'),
    );
    const row = await c.orderRow(orderId);
    return { receipt, row };
  };

  it('(a) RCPT TO 550 5.1.1 on every recipient: SUCCEEDED with DELIVERY_BOUNCED_PORTAL_FALLBACK, no delivery proof', async () => {
    const { receipt, row } = await paidWithMail(
      'q2-perm',
      new MailDeliveryError('bounce', { permanent: true }),
    );
    expect(receipt).toMatchObject({ status: 'SUCCEEDED', reason_code: 'DELIVERY_BOUNCED_PORTAL_FALLBACK' });
    expect(row.vos_55_email_delivered_at).toBeNull();
  });

  it('(b) our own failure (EAUTH 535 -> permanent:false): stays PENDING and is retried', async () => {
    const { receipt, row } = await paidWithMail(
      'q2-auth',
      new MailDeliveryError('auth', { permanent: false }),
    );
    expect(receipt?.status).toBe('PENDING');
    expect(receipt?.consecutive_failures).toBeGreaterThanOrEqual(1);
    expect(row.vos_55_email_delivered_at).toBeNull();
  });

  /** consult-3 Q7: a PARENT-paid order has two deduplicated recipients (applicant, payer); `behaviour` decides per address. */
  const twoRecipients = async (
    tag: string,
    behaviour: (isParent: boolean) => 'ok' | 'permanent' | 'transient',
  ) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const parent = `parent-${randomUUID().slice(0, 8)}@example.test`;
    adminSql(
      `UPDATE commerce.order SET paid_by_role = 'PARENT', payer_email = '${parent}' WHERE id = '${orderId}'`,
    );
    const applicantEmail = (
      await h.runtime.db
        .selectFrom('identity.applicant')
        .select('personal_email')
        .where('id', '=', s.applicantId)
        .executeTakeFirstOrThrow()
    ).personal_email;
    const sent: string[] = [];
    const strangers: string[] = [];
    const send = vi.spyOn(h.runtime.adapters.mail, 'send').mockImplementation((m) => {
      // a mail of THIS order (its idempotency key names the order) to anyone but its two recipients is a mis-send
      if (m.idempotencyKey.includes(orderId) && m.to !== parent && m.to !== applicantEmail)
        strangers.push(m.to);
      // only THIS order's receipt recipients: a still-pending receipt of an earlier test may fall due in the same drain
      if (m.to === parent || m.to === applicantEmail) sent.push(m.to);
      const b = behaviour(m.to === parent);
      if (b === 'ok') return Promise.resolve({ providerMessageId: 'test_receipt' });
      return Promise.reject(new MailDeliveryError(b, { permanent: b === 'permanent' }));
    });
    const events = captureEvents();
    try {
      expect(await c.payStatus(intentId)).toBe('PAID');
      await c.settle();
    } finally {
      send.mockRestore();
      events.restore();
    }
    const receipt = (await c.obligations(orderId)).find(
      (o) => o.kind === 'SEND_RECEIPT' && o.dedupe_key.startsWith('mail:vos55:'),
    );
    expect(strangers).toEqual([]); // no third-party recipient ever received this order's receipt
    return { receipt, row: await c.orderRow(orderId), events, sent, parent };
  };

  it('(c) [Q7] success + permanent elsewhere: SUCCEEDED/DELIVERED with the proof, and a P1 RECEIPT_RECIPIENT_UNDELIVERED naming roles only', async () => {
    const r = await twoRecipients('q7-c', (parentRecipient) => (parentRecipient ? 'permanent' : 'ok'));
    expect(r.receipt).toMatchObject({ status: 'SUCCEEDED', reason_code: 'DELIVERED' });
    expect(r.row.vos_55_email_delivered_at).not.toBeNull();
    const ev = r.events.named('RECEIPT_RECIPIENT_UNDELIVERED');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ severity: 'P1', roles: ['PAYER'] });
    expect(JSON.stringify(ev)).not.toContain(r.parent);
  });

  it('(d) [Q7] success + transient elsewhere: SUCCEEDED (first success time) and the P1 names the transient role', async () => {
    const r = await twoRecipients('q7-d', (parentRecipient) => (parentRecipient ? 'ok' : 'transient'));
    expect(r.receipt).toMatchObject({ status: 'SUCCEEDED', reason_code: 'DELIVERED' });
    expect(r.row.vos_55_email_delivered_at).not.toBeNull();
    expect(r.events.named('RECEIPT_RECIPIENT_UNDELIVERED')[0]).toMatchObject({ roles: ['APPLICANT'] });
  });

  it('(e) [Q7] no success and one transient + one permanent: PENDING, re-armed, whole set resent next attempt', async () => {
    const r = await twoRecipients('q7-e', (parentRecipient) => (parentRecipient ? 'permanent' : 'transient'));
    expect(r.receipt?.status).toBe('PENDING');
    expect(r.row.vos_55_email_delivered_at).toBeNull();
    expect(r.sent).toHaveLength(2);
    expect(r.events.named('RECEIPT_RECIPIENT_UNDELIVERED')).toHaveLength(0);
  });

  it('(f) [Q7] every recipient permanent: portal fallback with no delivery proof', async () => {
    const r = await twoRecipients('q7-f', () => 'permanent');
    expect(r.receipt).toMatchObject({ status: 'SUCCEEDED', reason_code: 'DELIVERY_BOUNCED_PORTAL_FALLBACK' });
    expect(r.row.vos_55_email_delivered_at).toBeNull();
  });
});
