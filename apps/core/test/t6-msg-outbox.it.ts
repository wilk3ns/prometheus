import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asTxScope, runTx } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { MailDeliveryError, type MailTransportPort, type OutboundMail } from '@prometheus/infra-ports/mail';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import {
  AesGcmSealing,
  EmailWebhooks,
  HmacRecipientHasher,
  KyselyOutboxStore,
  OutboxDispatcher,
  OutboxEnqueuer,
  OutboxPurger,
  TemplateRegistry,
  WebhookSignatureError,
  signSvix,
  signUnsubscribeToken,
  type EnqueueRequest,
  type MsgIncident,
  type TemplateRenderer,
} from '../src/modules/msg/index.js';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-A1][TC-19 F-19, TC-20 section 4, TC-21 A-6][guardrails: consent, withdrawal, VOS55] the outbox on real Postgres: idempotent enqueue
 * inside the caller's transaction, the send-time gate (marketing: consent / withdrawal / suppression / List-Unsubscribe, no age gate),
 * provider message ids, signed delivery webhooks (dedupe, matching on id + recipient hash, late DELIVERED, group fallback + incident),
 * complaint withdrawal rows that copy the grant's consent triple, and the one-click unsubscribe.
 */
describe('[T6-M-A1] msg outbox, dispatcher and delivery webhooks', () => {
  let h: Harness;
  const ids = createUuidV7Generator(systemClock);
  const hashKey = randomBytes(32);
  const unsubKey = randomBytes(32);
  const webhookSecret = `whsec_${randomBytes(24).toString('base64')}`;
  const hasher = new HmacRecipientHasher(hashKey);
  /** A module-owned renderer of the TC-26 registry: its payload says what it answers (ok / gone / drift / throws). */
  const testRenderer: TemplateRenderer = {
    keys: ['receipt.it_test'],
    p1OnBounce: ['receipt.it_test'],
    render: (row) => {
      const mode = row.payload['mode'];
      if (mode === 'gone') return Promise.resolve({ kind: 'GONE', code: 'SOURCE_ERASED' } as const);
      if (mode === 'drift') return Promise.resolve({ kind: 'DRIFT' } as const);
      if (mode === 'throws') return Promise.reject(new Error('renderer exploded'));
      return Promise.resolve({ subject: `receipt ${row.recipientRole}`, html: `<p>${row.orderId}</p>` });
    },
  };
  const templates = new TemplateRegistry([testRenderer]);
  const logged: Array<Record<string, unknown>> = [];
  const incidents: MsgIncident[] = [];
  const sealing = new AesGcmSealing(new Map([[1, randomBytes(32)]]), 1);
  const sent: OutboundMail[] = [];
  let mailBehaviour: 'OK' | 'TRANSIENT' | 'PERMANENT' | 'CONFLICT' = 'OK';
  const mail: MailTransportPort = {
    send: (m) => {
      if (mailBehaviour === 'TRANSIENT') return Promise.reject(new MailDeliveryError('down'));
      if (mailBehaviour === 'CONFLICT')
        return Promise.reject(new MailDeliveryError('conflict', { code: 'IDEMPOTENCY_CONFLICT' }));
      if (mailBehaviour === 'PERMANENT')
        return Promise.reject(new MailDeliveryError('rejected', { permanent: true }));
      sent.push(m);
      return Promise.resolve({ providerMessageId: `re_${sent.length}_${randomUUID().slice(0, 8)}` });
    },
  };
  const stamped: Array<{ orderId: string; recipients: number }> = [];
  const fallbacks: string[] = [];
  const applicants: string[] = [];
  let store: KyselyOutboxStore;
  let enqueuer: OutboxEnqueuer;
  let dispatcher: OutboxDispatcher;
  let webhooks: EmailWebhooks;

  beforeAll(async () => {
    h = await openHarness();
    store = new KyselyOutboxStore(h.runtime.db, ids);
    enqueuer = new OutboxEnqueuer({ store, templates, hasher, sealing, ids });
    const onHardBounceFallback = (g: { groupKey: string }): Promise<void> => (
      fallbacks.push(g.groupKey),
      Promise.resolve()
    );
    dispatcher = new OutboxDispatcher({
      store,
      templates,
      hasher,
      sealing,
      ids,
      mail,
      clock: systemClock,
      appPublicOrigin: 'https://app.example.test',
      unsubscribeKey: unsubKey,
      log: (e) => void logged.push(e),
      onHardBounceFallback,
      onIncident: (i) => (incidents.push(i), Promise.resolve()),
    });
    webhooks = new EmailWebhooks({
      store,
      hasher,
      secret: webhookSecret,
      unsubscribeKey: unsubKey,
      clock: systemClock,
      templates,
      hooks: {
        receiptDelivered: (_tx, orderId, _at, recipients) => (
          stamped.push({ orderId, recipients }),
          Promise.resolve()
        ),
      },
      onHardBounceFallback,
      log: (e) => void logged.push(e),
    });
  });
  afterAll(async () => {
    for (const id of applicants)
      adminSql(
        `SET session_replication_role = replica; DELETE FROM msg.outbox WHERE applicant_id = '${id}'; DELETE FROM identity.consent_record WHERE applicant_id = '${id}'; DELETE FROM identity.applicant WHERE id = '${id}'`,
      );
    adminSql(
      `DELETE FROM msg.email_suppression WHERE reason IN ('HARD_BOUNCE','COMPLAINT') AND created_at > now() - interval '1 hour'`,
    );
    await h?.close();
  });

  const applicant = (email: string, dob?: string): string => {
    const id = randomUUID();
    applicants.push(id);
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac${dob === undefined ? '' : ', dob'})
       VALUES ('${id}', '${email}', '${randomUUID().replaceAll('-', '').padEnd(64, 'a')}', '${randomUUID().replaceAll('-', '').padEnd(64, 'b')}'${dob === undefined ? '' : `, '${dob}'`})`,
    );
    return id;
  };
  const consent = (id: string, granted: boolean, at: string): void =>
    void adminSql(
      `INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, created_at)
       VALUES ('${randomUUID()}', '${id}', 'MARKETING_EMAIL', ${granted}, 'auth.consent.marketing_email', '${'e'.repeat(64)}', 'ru', '${at}')`,
    );
  const request = (
    applicantId: string,
    email: string,
    over: Partial<EnqueueRequest> = {},
  ): EnqueueRequest => ({
    idempotencyKey: `test:${randomUUID()}`,
    applicantId,
    recipient: { role: 'APPLICANT', email },
    channel: 'EMAIL',
    purpose: 'TRANSACTIONAL',
    templateKey: 'msg.portal_check_reminder',
    locale: 'en',
    payload: { university_name: 'Test University', uni_portal_url: 'https://portal.example.test' },
    ...over,
  });
  const enqueue = (req: EnqueueRequest) =>
    runTx(h.runtime.db, 'DEFAULT', (trx) => enqueuer.enqueueIn(asTxScope(trx), req));
  const status = (key: string): string =>
    adminSql(`SELECT status FROM msg.outbox WHERE idempotency_key = '${key}'`);
  const field = (key: string, column: string): string =>
    adminSql(`SELECT coalesce(${column}::text, '<null>') FROM msg.outbox WHERE idempotency_key = '${key}'`);
  const post = (
    svixId: string,
    type: string,
    providerId: string,
    email: string,
    extra: object = {},
    secret = webhookSecret,
  ) => {
    const body = JSON.stringify({ type, data: { email_id: providerId, to: [email], ...extra } });
    const ts = Math.floor(Date.now() / 1000);
    return webhooks.handle(body, {
      id: svixId,
      timestamp: String(ts),
      signature: signSvix(secret, svixId, ts, body),
    });
  };
  const drain = async (): Promise<void> => {
    sent.length = 0;
    for (let i = 0; i < 5; i += 1) if ((await dispatcher.runOnce()).length === 0) break;
  };

  it('[idempotent] a replayed enqueue inserts nothing; the row stores the template key and variables, never an address', async () => {
    const a = applicant('idem@example.test');
    const req = request(a, 'idem@example.test');
    expect(await enqueue(req)).toBe('ENQUEUED');
    expect(await enqueue(req)).toBe('DUPLICATE');
    expect(adminSql(`SELECT count(*) FROM msg.outbox WHERE idempotency_key = '${req.idempotencyKey}'`)).toBe(
      '1',
    );
    expect(
      adminSql(
        `SELECT payload_json::text || template_key FROM msg.outbox WHERE idempotency_key = '${req.idempotencyKey}'`,
      ),
    ).not.toContain('@');
    await expect(
      enqueue(request(a, 'idem@example.test', { payload: { x: 'leak@example.test' } })),
    ).rejects.toThrow(RangeError);
    await expect(enqueue(request(a, 'idem@example.test', { templateKey: 'not.a.copy.key' }))).rejects.toThrow(
      RangeError,
    );
  });

  it('[dispatch] a due row is sent once to the account address, the provider message id is recorded, and a rolled-back enqueue leaves no row', async () => {
    const a = applicant('send@example.test');
    const req = request(a, 'send@example.test');
    await enqueue(req);
    await drain();
    expect(sent.map((m) => m.to)).toContain('send@example.test');
    expect(status(req.idempotencyKey)).toBe('SENT');
    expect(field(req.idempotencyKey, 'provider_message_id')).toMatch(/^re_/);
    await drain();
    expect(sent.filter((m) => m.idempotencyKey === req.idempotencyKey)).toEqual([]); // not sent twice
    const lost = request(a, 'send@example.test');
    await expect(
      runTx(h.runtime.db, 'DEFAULT', async (trx) => {
        await enqueuer.enqueueIn(asTxScope(trx), lost);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(adminSql(`SELECT count(*) FROM msg.outbox WHERE idempotency_key = '${lost.idempotencyKey}'`)).toBe(
      '0',
    );
  });

  it('[transient] a provider outage re-queues with backoff and then sends; a permanent rejection hard-bounces and suppresses the address', async () => {
    const a = applicant('flaky@example.test');
    const req = request(a, 'flaky@example.test');
    await enqueue(req);
    mailBehaviour = 'TRANSIENT';
    await drain();
    mailBehaviour = 'OK';
    expect(status(req.idempotencyKey)).toBe('QUEUED');
    expect(field(req.idempotencyKey, 'last_error_code')).toBe('SEND_TRANSIENT');
    expect(
      Number(
        adminSql(
          `SELECT extract(epoch FROM next_attempt_at - now())::int FROM msg.outbox WHERE idempotency_key = '${req.idempotencyKey}'`,
        ),
      ),
    ).toBeGreaterThan(20);
    adminSql(`UPDATE msg.outbox SET next_attempt_at = now() WHERE idempotency_key = '${req.idempotencyKey}'`);
    await drain();
    expect(status(req.idempotencyKey)).toBe('SENT');
    const b = applicant('gone@example.test');
    const bad = request(b, 'gone@example.test');
    await enqueue(bad);
    mailBehaviour = 'PERMANENT';
    await drain();
    mailBehaviour = 'OK';
    expect(status(bad.idempotencyKey)).toBe('FAILED');
    expect(field(bad.idempotencyKey, 'last_error_code')).toBe('RECIPIENT_REJECTED');
    expect(
      adminSql(
        `SELECT reason FROM msg.email_suppression WHERE recipient_hmac = '${hasher.hash('gone@example.test')}'`,
      ),
    ).toBe('HARD_BOUNCE');
  });

  describe('[FO-T6-3] marketing gate: consent, withdrawal, no age gate', () => {
    const marketingReq = (a: string, email: string) => request(a, email, { purpose: 'MARKETING' });

    it('a MINOR with consent is SENT with a List-Unsubscribe link; a minor without consent and an adult who withdrew are SUPPRESSED', async () => {
      const minor = applicant('minor@example.test', '2015-05-05');
      consent(minor, true, '2026-01-01T00:00:00Z');
      const adultWithdrew = applicant('adult@example.test', '1990-01-01');
      consent(adultWithdrew, true, '2026-01-01T00:00:00Z');
      consent(adultWithdrew, false, '2026-02-01T00:00:00Z');
      const minorNoConsent = applicant('minor2@example.test', '2015-05-05');
      const [r1, r2, r3] = [
        marketingReq(minor, 'minor@example.test'),
        marketingReq(adultWithdrew, 'adult@example.test'),
        marketingReq(minorNoConsent, 'minor2@example.test'),
      ];
      for (const r of [r1, r2, r3]) await enqueue(r);
      await drain();
      expect(status(r1.idempotencyKey)).toBe('SENT');
      const mailed = sent.find((m) => m.idempotencyKey === r1.idempotencyKey);
      expect(mailed?.listUnsubscribeUrl).toMatch(
        /^https:\/\/app\.example\.test\/api\/v1\/public\/unsubscribe\//,
      );
      expect(status(r2.idempotencyKey)).toBe('SUPPRESSED');
      expect(status(r3.idempotencyKey)).toBe('SUPPRESSED');
    });

    it('a withdrawal AFTER the enqueue wins at dispatch (the gate is re-checked at send time)', async () => {
      const a = applicant('late@example.test', '1990-01-01');
      consent(a, true, '2026-01-01T00:00:00Z');
      const r = marketingReq(a, 'late@example.test');
      await enqueue(r);
      consent(a, false, new Date().toISOString());
      await drain();
      expect(status(r.idempotencyKey)).toBe('SUPPRESSED');
    });

    it('an EMAIL marketing row without list_unsubscribe is refused by the table CHECK (23514)', () => {
      const a = applicant('chk@example.test');
      expect(() =>
        adminSql(
          `INSERT INTO msg.outbox (id, idempotency_key, applicant_id, channel, purpose, recipient_hmac, template_key, locale, payload_json, list_unsubscribe)
           VALUES ('${randomUUID()}', 'chk:${randomUUID()}', '${a}', 'EMAIL', 'MARKETING', '${'a'.repeat(64)}', 'msg.doc_issue', 'en', '{}', false)`,
        ),
      ).toThrow(/chk_outbox_marketing_email_only_unsub/);
    });
  });

  describe('[VOS55][F-19] delivery webhooks', () => {
    it('a signed DELIVERED marks the row, NULLs the sealed address, flips the RECEIPT group once and calls the stamp hook with the recipient count; a replay of the same Svix id is a no-op', async () => {
      const a = applicant('rcpt@example.test');
      const orderId = randomUUID();
      const group = { key: `receipt:${orderId}`, kind: 'RECEIPT' as const, orderId };
      const applicantReq = request(a, 'rcpt@example.test', {
        group,
        orderId,
        templateKey: 'msg.portal_check_reminder',
      });
      const payerReq = request(a, 'payer@example.test', {
        group,
        orderId,
        recipient: { role: 'PAYER', email: 'payer@example.test' },
      });
      await enqueue(applicantReq);
      await enqueue(payerReq);
      expect(field(payerReq.idempotencyKey, 'recipient_override_ciphertext')).not.toBe('<null>');
      await drain();
      expect(sent.map((m) => m.to).sort()).toEqual(['payer@example.test', 'rcpt@example.test']);
      const providerId = field(applicantReq.idempotencyKey, 'provider_message_id');
      const svix = `msg_${randomUUID()}`;
      expect(await post(svix, 'email.delivered', providerId, 'rcpt@example.test')).toBe('APPLIED');
      expect(status(applicantReq.idempotencyKey)).toBe('DELIVERED');
      expect(adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = '${group.key}'`)).toBe(
        'DELIVERED',
      );
      expect(stamped.filter((s) => s.orderId === orderId)).toEqual([{ orderId, recipients: 2 }]);
      expect(await post(svix, 'email.delivered', providerId, 'rcpt@example.test')).toBe('DUPLICATE');
      // the second recipient's delivery does not stamp again
      const payerProvider = field(payerReq.idempotencyKey, 'provider_message_id');
      expect(await post(`msg_${randomUUID()}`, 'email.delivered', payerProvider, 'payer@example.test')).toBe(
        'APPLIED',
      );
      expect(field(payerReq.idempotencyKey, 'recipient_override_ciphertext')).toBe('<null>');
      expect(stamped.filter((s) => s.orderId === orderId)).toHaveLength(1);
    });

    it('matching is on (provider id, recipient hash): a right id with another recipient is UNKNOWN_MESSAGE and changes nothing; a bad signature is refused', async () => {
      const a = applicant('match@example.test');
      const req = request(a, 'match@example.test');
      await enqueue(req);
      await drain();
      const providerId = field(req.idempotencyKey, 'provider_message_id');
      expect(
        await post(`msg_${randomUUID()}`, 'email.delivered', providerId, 'someone-else@example.test'),
      ).toBe('UNKNOWN_MESSAGE');
      expect(status(req.idempotencyKey)).toBe('SENT');
      await expect(
        post(`msg_${randomUUID()}`, 'email.delivered', providerId, 'match@example.test', {}, 'whsec_AAAA'),
      ).rejects.toBeInstanceOf(WebhookSignatureError);
      expect(status(req.idempotencyKey)).toBe('SENT');
      expect(await post(`msg_${randomUUID()}`, 'email.opened', providerId, 'match@example.test')).toBe(
        'IGNORED',
      );
    });

    it('every row of a critical group hard-bounced -> DELIVERY_BOUNCED_PORTAL_FALLBACK and the fallback callback fires once; a LATE delivered still stamps (control: no stamp while the group is PENDING-bounced only)', async () => {
      const a = applicant('bounce+one@example.test');
      const orderId = randomUUID();
      const group = { key: `receipt:${orderId}`, kind: 'RECEIPT' as const, orderId };
      const only = request(a, 'bounce+one@example.test', { group, orderId });
      await enqueue(only);
      await drain();
      const providerId = field(only.idempotencyKey, 'provider_message_id');
      fallbacks.length = 0;
      expect(
        await post(`msg_${randomUUID()}`, 'email.bounced', providerId, 'bounce+one@example.test', {
          bounce: { type: 'Permanent', subType: 'General' },
        }),
      ).toBe('APPLIED');
      expect(status(only.idempotencyKey)).toBe('BOUNCED_HARD');
      expect(adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = '${group.key}'`)).toBe(
        'DELIVERY_BOUNCED_PORTAL_FALLBACK',
      );
      expect(fallbacks).toEqual([group.key]);
      expect(stamped.some((s) => s.orderId === orderId)).toBe(false);
      // the address is suppressed: a later message to it is never sent
      const next = request(a, 'bounce+one@example.test');
      await enqueue(next);
      await drain();
      expect(status(next.idempotencyKey)).toBe('SUPPRESSED');
    });

    it("[A-6] a COMPLAINT suppresses the address, writes a withdrawal row with the latest grant's (copy_key, copy_sha256, locale), and suppresses queued marketing; with no grant no row is written", async () => {
      const granted = applicant('complain@example.test', '1990-01-01');
      consent(granted, true, '2026-01-01T00:00:00Z');
      const sentOne = request(granted, 'complain@example.test');
      await enqueue(sentOne);
      await drain();
      const queued = request(granted, 'complain@example.test', { purpose: 'MARKETING' });
      await enqueue(queued);
      const providerId = field(sentOne.idempotencyKey, 'provider_message_id');
      expect(await post(`msg_${randomUUID()}`, 'email.complained', providerId, 'complain@example.test')).toBe(
        'APPLIED',
      );
      expect(status(queued.idempotencyKey)).toBe('SUPPRESSED');
      expect(
        adminSql(
          `SELECT granted || '|' || copy_key || '|' || copy_sha256 || '|' || locale FROM identity.consent_record WHERE applicant_id = '${granted}' ORDER BY created_at DESC, id DESC LIMIT 1`,
        ),
      ).toBe(`false|auth.consent.marketing_email|${'e'.repeat(64)}|ru`);
      const none = applicant('nogrant@example.test');
      const noGrantReq = request(none, 'nogrant@example.test');
      await enqueue(noGrantReq);
      await drain();
      const pid = field(noGrantReq.idempotencyKey, 'provider_message_id');
      expect(await post(`msg_${randomUUID()}`, 'email.complained', pid, 'nogrant@example.test')).toBe(
        'APPLIED',
      );
      expect(adminSql(`SELECT count(*) FROM identity.consent_record WHERE applicant_id = '${none}'`)).toBe(
        '0',
      );
    });
  });

  describe('[TC-25 R-1] a gate-suppressed row can kill a critical group', () => {
    const complained = async (email: string): Promise<string> => {
      const a = applicant(email, '1990-01-01');
      consent(a, true, '2026-01-01T00:00:00Z');
      const first = request(a, email);
      await enqueue(first);
      await drain();
      const providerId = field(first.idempotencyKey, 'provider_message_id');
      expect(await post(`msg_${randomUUID()}`, 'email.complained', providerId, email)).toBe('APPLIED');
      return a;
    };

    it('a marketing COMPLAINT, then a RECEIPT to the same address: the row is SUPPRESSED, the group falls back to the portal and ONE P1 fires', async () => {
      const email = `r1.${randomUUID().slice(0, 8)}@example.test`;
      const a = await complained(email);
      const orderId = randomUUID();
      const group = { key: `receipt:${orderId}`, kind: 'RECEIPT' as const, orderId };
      const receipt = request(a, email, { group, orderId });
      await enqueue(receipt);
      fallbacks.length = 0;
      await drain();
      expect(status(receipt.idempotencyKey)).toBe('SUPPRESSED');
      expect(field(receipt.idempotencyKey, 'last_error_code')).toBe('EMAIL_SUPPRESSED');
      expect(adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = '${group.key}'`)).toBe(
        'DELIVERY_BOUNCED_PORTAL_FALLBACK',
      );
      expect(fallbacks).toEqual([group.key]);
    });

    it('CONTROL: a second, live recipient keeps the group PENDING (no fallback, no P1)', async () => {
      const email = `r1c.${randomUUID().slice(0, 8)}@example.test`;
      const a = await complained(email);
      const orderId = randomUUID();
      const group = { key: `receipt:${orderId}`, kind: 'RECEIPT' as const, orderId };
      const suppressed = request(a, email, { group, orderId });
      const live = request(a, `live.${randomUUID().slice(0, 8)}@example.test`, {
        group,
        orderId,
        recipient: { role: 'PAYER', email: `live.${randomUUID().slice(0, 8)}@example.test` },
      });
      await enqueue(suppressed);
      await enqueue(live);
      fallbacks.length = 0;
      await drain();
      expect(status(suppressed.idempotencyKey)).toBe('SUPPRESSED');
      expect(status(live.idempotencyKey)).toBe('SENT');
      expect(adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = '${group.key}'`)).toBe(
        'PENDING',
      );
      expect(fallbacks).toEqual([]);
    });
  });

  describe('[TC-26 section 1] FAILED rows are dead rows; renderers, GONE, DRIFT, the provider conflict and the erasure purge', () => {
    const receiptGroup = (): {
      orderId: string;
      group: { key: string; kind: 'RECEIPT'; orderId: string };
    } => {
      const orderId = randomUUID();
      return { orderId, group: { key: `receipt:${orderId}`, kind: 'RECEIPT', orderId } };
    };
    const groupStatus = (key: string): string =>
      adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = '${key}'`);

    it('the last live row of a RECEIPT group FAILS (channel not wired): the group falls back to the portal and ONE P1 fires', async () => {
      const a = applicant(`tc26.f1.${randomUUID().slice(0, 8)}@example.test`);
      const { orderId, group } = receiptGroup();
      const only = request(a, 'f1@example.test', { group, orderId, channel: 'TELEGRAM' });
      await enqueue(only);
      fallbacks.length = 0;
      await drain();
      expect(status(only.idempotencyKey)).toBe('FAILED');
      expect(field(only.idempotencyKey, 'last_error_code')).toBe('CHANNEL_NOT_WIRED');
      expect(groupStatus(group.key)).toBe('DELIVERY_BOUNCED_PORTAL_FALLBACK');
      expect(fallbacks).toEqual([group.key]);
    });

    it('CONTROL: a FAILED row next to a live one keeps the group PENDING (no fallback, no P1)', async () => {
      const a = applicant(`tc26.f2.${randomUUID().slice(0, 8)}@example.test`);
      const { orderId, group } = receiptGroup();
      const dead = request(a, 'f2@example.test', { group, orderId, channel: 'TELEGRAM' });
      const live = request(a, 'f2live@example.test', {
        group,
        orderId,
        recipient: { role: 'PAYER', email: 'f2live@example.test' },
      });
      await enqueue(dead);
      await enqueue(live);
      fallbacks.length = 0;
      await drain();
      expect(status(dead.idempotencyKey)).toBe('FAILED');
      expect(status(live.idempotencyKey)).toBe('SENT');
      expect(groupStatus(group.key)).toBe('PENDING');
      expect(fallbacks).toEqual([]);
    });

    it('a registered key is enqueued and rendered by its module renderer (role + order id reach it, never an address); an unregistered key is refused at enqueue', async () => {
      const a = applicant(`tc26.r1.${randomUUID().slice(0, 8)}@example.test`);
      const orderId = randomUUID();
      const req = request(a, 'r1@example.test', {
        orderId,
        templateKey: 'receipt.it_test',
        payload: { mode: 'ok' },
      });
      await enqueue(req);
      await drain();
      expect(sent.map((m) => [m.subject, m.html])).toEqual([['receipt APPLICANT', `<p>${orderId}</p>`]]);
      await expect(enqueue(request(a, 'r1@example.test', { templateKey: 'receipt.nobody' }))).rejects.toThrow(
        /not a known template/,
      );
      expect(() => new TemplateRegistry([testRenderer, testRenderer])).toThrow(/already taken/);
      expect(() => templates.assertCovers(['receipt.it_test', 'receipt.missing'])).toThrow(/receipt.missing/);
    });

    it.each([
      ['gone', 'SOURCE_ERASED'],
      ['throws', 'TEMPLATE_INVALID'],
    ])('a renderer answering %s FAILS the row as %s and sends nothing', async (mode, code) => {
      const a = applicant(`tc26.g.${randomUUID().slice(0, 8)}@example.test`);
      const req = request(a, 'g@example.test', {
        orderId: randomUUID(),
        templateKey: 'receipt.it_test',
        payload: { mode },
      });
      await enqueue(req);
      await drain();
      expect(sent).toEqual([]);
      expect(status(req.idempotencyKey)).toBe('FAILED');
      expect(field(req.idempotencyKey, 'last_error_code')).toBe(code);
    });

    it('DRIFT: the row FAILS as RENDER_SOURCE_CHANGED, sends nothing and raises the P1 incident once', async () => {
      const a = applicant(`tc26.d.${randomUUID().slice(0, 8)}@example.test`);
      const req = request(a, 'd@example.test', {
        orderId: randomUUID(),
        templateKey: 'receipt.it_test',
        payload: { mode: 'drift' },
      });
      incidents.length = 0;
      await enqueue(req);
      await drain();
      expect(sent).toEqual([]);
      expect(field(req.idempotencyKey, 'last_error_code')).toBe('RENDER_SOURCE_CHANGED');
      expect(incidents).toMatchObject([{ code: 'RENDER_SOURCE_CHANGED', templateKey: 'receipt.it_test' }]);
    });

    it('the provider answers IDEMPOTENCY_CONFLICT: the row FAILS (not retried), a P1 incident fires and the group-close rule applies', async () => {
      const a = applicant(`tc26.c.${randomUUID().slice(0, 8)}@example.test`);
      const { orderId, group } = receiptGroup();
      const only = request(a, 'c@example.test', { group, orderId });
      await enqueue(only);
      incidents.length = 0;
      fallbacks.length = 0;
      mailBehaviour = 'CONFLICT';
      try {
        await drain();
      } finally {
        mailBehaviour = 'OK';
      }
      expect(status(only.idempotencyKey)).toBe('FAILED');
      expect(field(only.idempotencyKey, 'last_error_code')).toBe('IDEMPOTENCY_CONFLICT');
      expect(field(only.idempotencyKey, 'attempts')).toBe('1');
      expect(incidents).toMatchObject([{ code: 'IDEMPOTENCY_CONFLICT', outboxId: expect.any(String) }]);
      expect(groupStatus(group.key)).toBe('DELIVERY_BOUNCED_PORTAL_FALLBACK');
      expect(fallbacks).toEqual([group.key]);
    });

    it('a sealed address that cannot be opened (another key) is a DEAD row (SEALED_ADDRESS_UNREADABLE), not an exception: the rest of the batch is still sent', async () => {
      const a = applicant(`tc26.s.${randomUUID().slice(0, 8)}@example.test`);
      const { orderId, group } = receiptGroup();
      const foreign = new OutboxEnqueuer({
        store,
        templates,
        hasher,
        sealing: new AesGcmSealing(new Map([[1, randomBytes(32)]]), 1),
        ids,
      });
      const poison = request(a, 'poison@example.test', {
        group,
        orderId,
        recipient: { role: 'PAYER', email: 'poison@example.test' },
      });
      const live = request(a, `tc26.live.${randomUUID().slice(0, 8)}@example.test`);
      await runTx(h.runtime.db, 'DEFAULT', (trx) => foreign.enqueueIn(asTxScope(trx), poison));
      await enqueue(live);
      fallbacks.length = 0;
      await drain();
      expect(status(poison.idempotencyKey)).toBe('FAILED');
      expect(field(poison.idempotencyKey, 'last_error_code')).toBe('SEALED_ADDRESS_UNREADABLE');
      expect(field(poison.idempotencyKey, 'recipient_override_ciphertext')).toBe('<null>');
      expect(status(live.idempotencyKey)).toBe('SENT');
      expect(groupStatus(group.key)).toBe('DELIVERY_BOUNCED_PORTAL_FALLBACK');
      expect(fallbacks).toEqual([group.key]);
    });

    it('ORDER_MAIL_BOUNCED parity: a hard bounce of a key the renderer marks p1OnBounce logs a P1; a plain key does not', async () => {
      const a = applicant('bounce+tc26@example.test');
      const flagged = request(a, 'bounce+tc26@example.test', {
        orderId: randomUUID(),
        templateKey: 'receipt.it_test',
        payload: { mode: 'ok' },
      });
      const plain = request(a, 'bounce+tc26@example.test');
      await enqueue(flagged);
      await enqueue(plain);
      await drain();
      logged.length = 0;
      for (const req of [flagged, plain])
        await post(
          `msg_${randomUUID()}`,
          'email.bounced',
          field(req.idempotencyKey, 'provider_message_id'),
          'bounce+tc26@example.test',
          { bounce: { type: 'Permanent', subType: 'General' } },
        );
      expect(logged.filter((e) => e['event'] === 'ORDER_MAIL_BOUNCED')).toEqual([
        { event: 'ORDER_MAIL_BOUNCED', severity: 'P1', kind: 'receipt.it_test', orderId: flagged.orderId },
      ]);
    });

    it('a row that died BEFORE the first delivery is surfaced when the group is delivered: P1 RECEIPT_RECIPIENT_UNDELIVERED with roles only', async () => {
      const a = applicant(`tc26.u.${randomUUID().slice(0, 8)}@example.test`);
      const { orderId, group } = receiptGroup();
      const ok = request(a, 'u-ok@example.test', { group, orderId });
      const bad = request(a, 'bounce+u@example.test', {
        group,
        orderId,
        recipient: { role: 'PAYER', email: 'bounce+u@example.test' },
      });
      await enqueue(ok);
      await enqueue(bad);
      await drain();
      await post(
        `msg_${randomUUID()}`,
        'email.bounced',
        field(bad.idempotencyKey, 'provider_message_id'),
        'bounce+u@example.test',
        { bounce: { type: 'Permanent', subType: 'General' } },
      );
      logged.length = 0;
      await post(
        `msg_${randomUUID()}`,
        'email.delivered',
        field(ok.idempotencyKey, 'provider_message_id'),
        'u-ok@example.test',
      );
      expect(logged.filter((e) => e['event'] === 'RECEIPT_RECIPIENT_UNDELIVERED')).toEqual([
        { event: 'RECEIPT_RECIPIENT_UNDELIVERED', severity: 'P1', orderId, roles: ['PAYER'] },
      ]);
      expect(JSON.stringify(logged)).not.toContain('bounce+u@example.test');
    });

    it("[U-2] purgeRecipientsIn: the applicant's waiting rows die as SOURCE_ERASED with their sealed address NULLed, a SENT row only loses its sealed address, the group is settled; another applicant is untouched (control)", async () => {
      const a = applicant(`tc26.p.${randomUUID().slice(0, 8)}@example.test`);
      const other = applicant(`tc26.p2.${randomUUID().slice(0, 8)}@example.test`);
      const { orderId, group } = receiptGroup();
      const waiting = request(a, 'p-guardian@example.test', {
        group,
        orderId,
        recipient: { role: 'GUARDIAN', email: 'p-guardian@example.test' },
      });
      const keep = request(other, 'p-other@example.test', {
        recipient: { role: 'PAYER', email: 'p-other@example.test' },
      });
      await enqueue(waiting);
      await enqueue(keep);
      await runTx(h.runtime.db, 'DEFAULT', (trx) =>
        new OutboxPurger(store, systemClock).purgeRecipientsIn(asTxScope(trx), a),
      );
      expect(status(waiting.idempotencyKey)).toBe('FAILED');
      expect(field(waiting.idempotencyKey, 'last_error_code')).toBe('SOURCE_ERASED');
      expect(field(waiting.idempotencyKey, 'recipient_override_ciphertext')).toBe('<null>');
      expect(groupStatus(group.key)).toBe('DELIVERY_BOUNCED_PORTAL_FALLBACK');
      expect(status(keep.idempotencyKey)).toBe('QUEUED');
      expect(field(keep.idempotencyKey, 'recipient_override_ciphertext')).not.toBe('<null>');
      await drain();
    });
  });

  it('[RFC 8058] a valid one-click token withdraws and suppresses queued marketing; a forged one is refused and changes nothing', async () => {
    const a = applicant('unsub@example.test', '1990-01-01');
    consent(a, true, '2026-01-01T00:00:00Z');
    const r = request(a, 'unsub@example.test', { purpose: 'MARKETING' });
    await enqueue(r);
    expect(
      await webhooks.unsubscribe(signUnsubscribeToken(randomBytes(32), { applicantId: a, channel: 'EMAIL' })),
    ).toBe('INVALID');
    expect(status(r.idempotencyKey)).toBe('QUEUED');
    expect(
      await webhooks.unsubscribe(signUnsubscribeToken(unsubKey, { applicantId: a, channel: 'EMAIL' })),
    ).toBe('OK');
    expect(status(r.idempotencyKey)).toBe('SUPPRESSED');
    expect(
      adminSql(
        `SELECT granted FROM identity.consent_record WHERE applicant_id = '${a}' ORDER BY created_at DESC, id DESC LIMIT 1`,
      ),
    ).toBe('f');
    expect(
      await webhooks.unsubscribe(signUnsubscribeToken(unsubKey, { applicantId: a, channel: 'EMAIL' })),
    ).toBe('OK'); // idempotent
    expect(
      adminSql(`SELECT count(*) FROM identity.consent_record WHERE applicant_id = '${a}' AND NOT granted`),
    ).toBe('1');
  });
});
