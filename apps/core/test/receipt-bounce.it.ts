import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MailDeliveryError } from '@prometheus/infra-ports/mail';
import { captureEvents } from './support/voice-it.js';
import { openHarness, type Harness } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G6][M-l][consult-2 Q2][T6 TC-26 section 1] VOS55 receipt: the obligation writes ONE outbox row per distinct address into the group
 * `receipt:{orderId}` and settles `ENQUEUED`; a permanent bounce of every row falls back to the portal (P1, no delivery proof); our own
 * outage stays queued and is retried by the outbox; the first DELIVERED webhook stamps VÕS § 55. Same behaviours as T4, new mechanism.
 */
describe('[T4-G6][TC-26] VOS55 receipt bounce handling on the outbox', () => {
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

  type Behaviour = 'ok' | 'permanent' | 'transient';

  /** `behaviour` decides per address; an `ok` mail goes through the real local transport (and so earns its signed DELIVERED event). */
  const run = async (tag: string, behaviour: (isParent: boolean) => Behaviour, parentPaid = false) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const parent = `parent-${randomUUID().slice(0, 8)}@example.test`;
    if (parentPaid)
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
    const transport = h.runtime.adapters.mail;
    const original = transport.send.bind(transport);
    const attempts: string[] = [];
    const strangers: string[] = [];
    const send = vi.spyOn(transport, 'send').mockImplementation((m) => {
      if (!m.idempotencyKey.startsWith(`receipt:${orderId}:`)) return original(m); // another test's still-queued mail
      if (m.to !== parent && m.to !== applicantEmail) strangers.push(m.to); // a mis-send: nobody else may get this order's receipt
      attempts.push(m.to);
      const b = behaviour(m.to === parent);
      if (b === 'ok') return original(m);
      return Promise.reject(new MailDeliveryError(b, { permanent: b === 'permanent' }));
    });
    const events = captureEvents();
    const stampOf = async () => (await c.orderRow(orderId)).vos_55_email_delivered_at;
    try {
      expect(await c.payStatus(intentId)).toBe('PAID');
      await c.settle();
      await c.flushMail();
    } finally {
      send.mockRestore();
    }
    const receipt = (await c.obligations(orderId)).find(
      (o) => o.kind === 'SEND_RECEIPT' && o.dedupe_key.startsWith('mail:vos55:'),
    );
    const rows = (): Array<{ role: string; status: string; code: string }> =>
      adminSql(
        `SELECT recipient_role || '|' || status || '|' || coalesce(last_error_code, '') FROM msg.outbox
          WHERE idempotency_key LIKE 'receipt:${orderId}:%' ORDER BY recipient_role`,
      )
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => {
          const [role = '', status = '', code = ''] = l.split('|');
          return { role, status, code };
        });
    const group = (): string =>
      adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = 'receipt:${orderId}'`);
    return { orderId, receipt, rows, group, attempts, strangers, events, stampOf, parent, send };
  };

  it('(a) every recipient rejected at the provider (550 5.1.1): SUCCEEDED/ENQUEUED, the group falls back to the portal, ONE P1 ticket, no delivery proof', async () => {
    const r = await run('q2-perm', () => 'permanent');
    expect(r.receipt).toMatchObject({ status: 'SUCCEEDED', reason_code: 'ENQUEUED' });
    expect(r.group()).toBe('DELIVERY_BOUNCED_PORTAL_FALLBACK');
    expect(r.rows()).toEqual([{ role: 'APPLICANT', status: 'FAILED', code: 'RECIPIENT_REJECTED' }]);
    expect(await r.stampOf()).toBeNull();
    expect(
      adminSql(
        `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'BOUNCE:receipt:${r.orderId}'`,
      ),
    ).toBe('1');
    r.events.restore();
  });

  it('(b) our own outage (permanent:false): the row stays queued and the OUTBOX retries it; once the mail is back the stamp lands', async () => {
    const r = await run('q2-auth', () => 'transient');
    expect(r.receipt).toMatchObject({ status: 'SUCCEEDED', reason_code: 'ENQUEUED' });
    expect(r.rows()).toEqual([{ role: 'APPLICANT', status: 'QUEUED', code: 'SEND_TRANSIENT' }]);
    expect(r.group()).toBe('PENDING');
    expect(await r.stampOf()).toBeNull();
    // the mail is back: the row falls due and goes out once
    adminSql(
      `UPDATE msg.outbox SET next_attempt_at = now() - interval '1 minute' WHERE idempotency_key LIKE 'receipt:${r.orderId}:%' AND status = 'QUEUED'`,
    );
    await c.flushMail();
    await c.until(async () => (await r.stampOf()) ?? undefined);
    expect(r.rows()).toEqual([{ role: 'APPLICANT', status: 'DELIVERED', code: '' }]);
    r.events.restore();
  });

  it('(c) [Q7] one delivered + the payer permanently rejected: the DELIVERED webhook stamps with the proof, and a P1 RECEIPT_RECIPIENT_UNDELIVERED names roles only', async () => {
    const r = await run('q7-c', (parentRecipient) => (parentRecipient ? 'permanent' : 'ok'), true);
    await c.until(async () => (await r.stampOf()) ?? undefined);
    expect(r.receipt).toMatchObject({ status: 'SUCCEEDED', reason_code: 'ENQUEUED' });
    expect(r.rows()).toEqual([
      { role: 'APPLICANT', status: 'DELIVERED', code: '' },
      { role: 'PAYER', status: 'FAILED', code: 'RECIPIENT_REJECTED' },
    ]);
    expect(r.group()).toBe('DELIVERED');
    const proof = adminSql(
      `SELECT count(*) FROM compliance.checkout_attestation_log WHERE order_id = '${r.orderId}' AND kind = 'DELIVERY_PROOF'`,
    );
    expect(proof).toBe('1');
    const ev = r.events.named('RECEIPT_RECIPIENT_UNDELIVERED').filter((e) => e['orderId'] === r.orderId);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ severity: 'P1', roles: ['PAYER'] });
    expect(JSON.stringify(ev)).not.toContain(r.parent);
    r.events.restore();
  });

  it('(d) [Q7] one delivered + the payer transient: the stamp lands, the payer row stays queued for the outbox retry', async () => {
    const r = await run('q7-d', (parentRecipient) => (parentRecipient ? 'transient' : 'ok'), true);
    await c.until(async () => (await r.stampOf()) ?? undefined);
    expect(r.receipt).toMatchObject({ status: 'SUCCEEDED', reason_code: 'ENQUEUED' });
    expect(r.rows()).toEqual([
      { role: 'APPLICANT', status: 'DELIVERED', code: '' },
      { role: 'PAYER', status: 'QUEUED', code: 'SEND_TRANSIENT' },
    ]);
    r.events.restore();
  });

  it('(e) [Q7] no delivery, one transient + one permanent: the group stays PENDING (a live row remains), no proof, no UNDELIVERED P1, both attempted', async () => {
    const r = await run('q7-e', (parentRecipient) => (parentRecipient ? 'permanent' : 'transient'), true);
    expect(r.group()).toBe('PENDING');
    expect(await r.stampOf()).toBeNull();
    expect(r.attempts).toHaveLength(2);
    expect(r.events.named('RECEIPT_RECIPIENT_UNDELIVERED')).toHaveLength(0);
    r.events.restore();
  });

  it('(f) [Q7] every recipient permanent: portal fallback with no delivery proof; no third party ever got the receipt', async () => {
    const r = await run('q7-f', () => 'permanent', true);
    expect(r.group()).toBe('DELIVERY_BOUNCED_PORTAL_FALLBACK');
    expect(await r.stampOf()).toBeNull();
    expect(r.strangers).toEqual([]);
    r.events.restore();
  });

  it('[TC-26] one row per distinct address, role precedence APPLICANT > GUARDIAN > PAYER: a payer who is also the applicant gets ONE mail', async () => {
    const s = await c.buyer('tc26-dedupe');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const email = (
      await h.runtime.db
        .selectFrom('identity.applicant')
        .select('personal_email')
        .where('id', '=', s.applicantId)
        .executeTakeFirstOrThrow()
    ).personal_email;
    adminSql(
      `UPDATE commerce.order SET paid_by_role = 'PARENT', payer_email = '${email}' WHERE id = '${orderId}'`,
    );
    expect(await c.payStatus(intentId)).toBe('PAID');
    await c.settle();
    expect(
      adminSql(
        `SELECT recipient_role || '|' || idempotency_key FROM msg.outbox WHERE order_id = '${orderId}' AND template_key = 'receipt.vos55'`,
      ),
    ).toBe(`APPLICANT|receipt:${orderId}:APPLICANT`);
    await c.flushMail();
  });
});
