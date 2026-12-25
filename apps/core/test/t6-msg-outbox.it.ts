import { consentLedger } from '../src/composition/msg.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asTxScope, runTx } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { TelegramApiError } from '@prometheus/infra-ports/telegram';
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
  type WebhookDeps,
  signSvix,
  signUnsubscribeToken,
  type EnqueueRequest,
  enqueueStaffMessageIn,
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
    payloadKeys: { 'receipt.it_test': ['mode'] },
    render: (row) => {
      const mode = row.payload['mode'];
      // 'flaky': the first render of an order throws (a database blip), every later one succeeds
      if (mode === 'flaky' && row.orderId !== null && !flakySeen.has(row.orderId)) {
        flakySeen.add(row.orderId);
        return Promise.reject(new Error('transient source read failed'));
      }
      if (mode === 'gone') return Promise.resolve({ kind: 'GONE', code: 'SOURCE_ERASED' } as const);
      if (mode === 'drift') return Promise.resolve({ kind: 'DRIFT' } as const);
      if (mode === 'throws') return Promise.reject(new Error('renderer exploded'));
      return Promise.resolve({ subject: `receipt ${row.recipientRole}`, html: `<p>${row.orderId}</p>` });
    },
  };
  const flakySeen = new Set<string>();
  const templates = new TemplateRegistry([testRenderer]);
  const logged: Array<Record<string, unknown>> = [];
  const incidents: MsgIncident[] = [];
  const sealing = new AesGcmSealing(new Map([[1, randomBytes(32)]]), 1);
  const sent: OutboundMail[] = [];
  let mailBehaviour: 'OK' | 'TRANSIENT' | 'PERMANENT' | 'CONFLICT' | 'LOST_RESPONSE' = 'OK';
  /** The provider's idempotency: one key, one message, one provider id, replayed on every later send of that key. */
  const providerIds = new Map<string, string>();
  /** The provider's webhook outrunning the send's own bookkeeping: called with the provider id BEFORE `send` resolves (zero delay, no hiding). */
  let providerAccepted: ((providerId: string, to: string) => Promise<void>) | undefined;
  const mail: MailTransportPort = {
    send: async (m) => {
      if (mailBehaviour === 'TRANSIENT') throw new MailDeliveryError('down');
      if (mailBehaviour === 'CONFLICT')
        throw new MailDeliveryError('conflict', { code: 'IDEMPOTENCY_CONFLICT' });
      if (mailBehaviour === 'PERMANENT') throw new MailDeliveryError('rejected', { permanent: true });
      sent.push(m);
      const providerMessageId =
        providerIds.get(m.idempotencyKey) ?? `re_${sent.length}_${randomUUID().slice(0, 8)}`;
      providerIds.set(m.idempotencyKey, providerMessageId);
      // the provider accepted and recorded the message, but its answer never reached us
      if (mailBehaviour === 'LOST_RESPONSE') throw new MailDeliveryError('timeout after accept');
      await providerAccepted?.(providerMessageId, m.to);
      return { providerMessageId };
    },
  };
  /** The student bot, as the dispatcher sees it: what it was asked to send, and how it answers. */
  const tgSent: Array<{ chatId: bigint; text: string }> = [];
  let tgBehaviour: 'OK' | 'TRANSIENT' | 'BLOCKED' = 'OK';
  const chatOf = new Map<string, bigint>();
  const STAFF_ADMIN = '00000000-0000-4000-8000-0000000000b7';
  const stamped: Array<{ orderId: string; recipients: number }> = [];
  const fallbacks: string[] = [];
  const applicants: string[] = [];
  let store: KyselyOutboxStore;
  let enqueuer: OutboxEnqueuer;
  let dispatcher: OutboxDispatcher;
  let dispatcherDeps: ConstructorParameters<typeof OutboxDispatcher>[0];
  let webhooks: EmailWebhooks;
  let webhookDeps: WebhookDeps;

  beforeAll(async () => {
    h = await openHarness();
    store = new KyselyOutboxStore(h.runtime.db, ids, consentLedger(ids));
    enqueuer = new OutboxEnqueuer({ store, templates, hasher, sealing, ids });
    const onHardBounceFallback = (g: { groupKey: string }): Promise<void> => (
      fallbacks.push(g.groupKey),
      Promise.resolve()
    );
    dispatcherDeps = {
      store,
      templates,
      hasher,
      sealing,
      ids,
      mail,
      telegram: {
        send: (chatId, text) => {
          if (tgBehaviour === 'TRANSIENT')
            return Promise.reject(new TelegramApiError('down', { status: 503 }));
          if (tgBehaviour === 'BLOCKED')
            return Promise.reject(new TelegramApiError('blocked', { status: 403 }));
          tgSent.push({ chatId, text });
          return Promise.resolve({ messageId: 4242 });
        },
      },
      chats: {
        findChatByApplicant: (id) => {
          const chatId = chatOf.get(id);
          return Promise.resolve(chatId === undefined ? null : { chatId });
        },
      },
      clock: systemClock,
      publicSiteOrigin: 'https://site.example.test',
      unsubscribeKey: unsubKey,
      muteToken: (applicationId) => `mute-for-${applicationId}`,
      log: (e) => void logged.push(e),
      onHardBounceFallback,
      onIncident: (i) => (incidents.push(i), Promise.resolve()),
    };
    dispatcher = new OutboxDispatcher(dispatcherDeps);
    webhookDeps = {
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
      onIncident: (i) => (incidents.push(i), Promise.resolve()),
    };
    webhooks = new EmailWebhooks(webhookDeps);
  });
  afterAll(async () => {
    for (const id of applicants)
      adminSql(
        `SET session_replication_role = replica; DELETE FROM msg.conversation_message WHERE applicant_id = '${id}'; DELETE FROM msg.conversation_thread WHERE applicant_id = '${id}'; DELETE FROM msg.outbox WHERE applicant_id = '${id}'; DELETE FROM identity.consent_record WHERE applicant_id = '${id}'; DELETE FROM identity.applicant WHERE id = '${id}'`,
      );
    adminSql(`DELETE FROM ops.admin_user WHERE id = '${STAFF_ADMIN}'`);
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
  const postTo = (
    target: EmailWebhooks,
    svixId: string,
    type: string,
    providerId: string,
    email: string,
    extra: object = {},
    secret = webhookSecret,
  ) => {
    const body = JSON.stringify({ type, data: { email_id: providerId, to: [email], ...extra } });
    const ts = Math.floor(Date.now() / 1000);
    return target.handle(body, {
      id: svixId,
      timestamp: String(ts),
      signature: signSvix(secret, svixId, ts, body),
    });
  };
  const post = (
    svixId: string,
    type: string,
    providerId: string,
    email: string,
    extra: object = {},
    secret = webhookSecret,
  ) => postTo(webhooks, svixId, type, providerId, email, extra, secret);
  const drain = async (): Promise<void> => {
    sent.length = 0;
    for (let i = 0; i < 5; i += 1) if ((await dispatcher.runOnce()).length === 0) break;
  };

  it('[clock] a fresh row is due whatever the application clock says: a dispatcher whose clock runs 10 minutes BEHIND the database still claims it (rows were stamped by the database clock and claimed against the application clock: a drift of a few ms made the first drain find nothing)', async () => {
    const a = applicant('clock-skew@example.test');
    const req = request(a, 'clock-skew@example.test');
    expect(await enqueue(req)).toBe('ENQUEUED');
    const behind = new OutboxDispatcher({
      ...dispatcherDeps,
      clock: { now: () => new Date(Date.now() - 10 * 60_000) },
    });
    sent.length = 0;
    const out = await behind.runOnce();
    expect(out.length).toBeGreaterThanOrEqual(1);
    expect(status(req.idempotencyKey)).toBe('SENT');
    expect(
      sent.some((m) => m.idempotencyKey.includes(req.idempotencyKey) || m.to === 'clock-skew@example.test'),
    ).toBe(true);
  });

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
      enqueue(request(a, 'idem@example.test', { payload: { university_name: 'leak@example.test' } })),
    ).rejects.toThrow(/no e-mail address/);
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
    adminSql(
      `UPDATE msg.outbox SET next_attempt_at = now() - interval '1 minute' WHERE idempotency_key = '${req.idempotencyKey}'`,
    );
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
        /^https:\/\/site\.example\.test\/api\/v1\/public\/unsubscribe\//,
      );
      // the header is invisible to a person: the body carries the same unsubscribe as a visible page link, the token in the FRAGMENT (ENG-T7 M-0.2b)
      const page = /https:\/\/site\.example\.test\/en\/unsubscribe\/#u=([A-Za-z0-9_.-]+)/.exec(
        mailed?.html ?? '',
      );
      expect(page?.[1], 'the unsubscribe page link is in the body').toBeDefined();
      expect(mailed?.listUnsubscribeUrl).toMatch(
        new RegExp(`/unsubscribe/${(page?.[1] ?? '').replaceAll('.', '\\.')}$`),
      );
      expect(status(r2.idempotencyKey)).toBe('SUPPRESSED');
      expect(status(r3.idempotencyKey)).toBe('SUPPRESSED');
    });

    it('CONTROL: a transactional mail carries no unsubscribe link; the portal-check reminder carries the mute page link (fragment token, COPY-U1 label), and only it [ENG-T7 M-0.2b]', async () => {
      const a = applicant('links@example.test');
      const application = randomUUID();
      const plain = request(a, 'links@example.test', { templateKey: 'msg.matches_ready', payload: {} });
      const reminder = request(a, 'links@example.test', { applicationId: application, locale: 'ru' });
      await enqueue(plain);
      await enqueue(reminder);
      await drain();
      const html = (key: string): string => sent.find((m) => m.idempotencyKey === key)?.html ?? '';
      expect(html(plain.idempotencyKey)).not.toMatch(/unsubscribe|reminders\/mute|<a /);
      expect(html(reminder.idempotencyKey)).toContain(
        `<a href="https://site.example.test/ru/reminders/mute/#m=mute-for-${application}">`,
      );
      expect(html(reminder.idempotencyKey)).not.toContain('unsubscribe');
      expect(html(reminder.idempotencyKey)).toContain('Отключить напоминания для этого вуза');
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

    it.each([['gone', 'SOURCE_ERASED']])(
      'a renderer answering %s FAILS the row as %s and sends nothing',
      async (mode, code) => {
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
      },
    );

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
      // C-2: the same fact is a typed incident (a ticket), not only a log line
      expect(incidents).toContainEqual({
        code: 'ORDER_MAIL_BOUNCED',
        orderId: flagged.orderId,
        templateKey: 'receipt.it_test',
      });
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
      expect(incidents).toContainEqual({ code: 'RECEIPT_RECIPIENT_UNDELIVERED', orderId, roles: ['PAYER'] });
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
        new OutboxPurger(store, systemClock, (e) => void logged.push(e)).purgeRecipientsIn(asTxScope(trx), a),
      );
      expect(status(waiting.idempotencyKey)).toBe('FAILED');
      expect(field(waiting.idempotencyKey, 'last_error_code')).toBe('SOURCE_ERASED');
      expect(field(waiting.idempotencyKey, 'recipient_override_ciphertext')).toBe('<null>');
      expect(groupStatus(group.key)).toBe('DELIVERY_BOUNCED_PORTAL_FALLBACK');
      expect(status(keep.idempotencyKey)).toBe('QUEUED');
      expect(field(keep.idempotencyKey, 'recipient_override_ciphertext')).not.toBe('<null>');
      // architect ruling 3: no P1 for a purged receipt, one P3 line with COUNTS only
      const purged = logged.filter((e) => e['event'] === 'OUTBOX_PURGED_BY_ERASURE');
      expect(purged.at(-1)).toEqual({
        event: 'OUTBOX_PURGED_BY_ERASURE',
        severity: 'P3',
        rows: 1,
        receiptGroups: 1,
      });
      expect(JSON.stringify(purged)).not.toMatch(/@|example\.test/);
      // CONTROL: the same purge again finds nothing waiting and logs nothing
      const before = purged.length;
      await runTx(h.runtime.db, 'DEFAULT', (trx) =>
        new OutboxPurger(store, systemClock, (e) => void logged.push(e)).purgeRecipientsIn(asTxScope(trx), a),
      );
      expect(logged.filter((e) => e['event'] === 'OUTBOX_PURGED_BY_ERASURE')).toHaveLength(before);
      await drain();
    });
  });

  describe('[T6-M-A1 cycle 2] review fixes: early events, transient renders, exhausted rows, payload allowlist, late bounces, recipient count', () => {
    const receiptGroup = (): {
      orderId: string;
      group: { key: string; kind: 'RECEIPT'; orderId: string };
    } => {
      const orderId = randomUUID();
      return { orderId, group: { key: `receipt:${orderId}`, kind: 'RECEIPT', orderId } };
    };
    const groupStatus = (key: string): string =>
      adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = '${key}'`);
    const ledger = (svixId: string): string =>
      adminSql(`SELECT count(*) FROM msg.email_webhook_event WHERE provider_event_id = '${svixId}'`);
    const makeDue = (key: string): void =>
      void adminSql(
        `UPDATE msg.outbox SET next_attempt_at = now() - interval '1 second' WHERE idempotency_key = '${key}'`,
      );

    /** Sends one receipt row while the provider's DELIVERED event arrives BEFORE the send returns (what a 0 ms provider does). */
    const sendWithEarlyEvent = async (target: EmailWebhooks) => {
      const email = `early.${randomUUID().slice(0, 8)}@example.test`;
      const a = applicant(email);
      const { orderId, group } = receiptGroup();
      const req = request(a, email, { group, orderId });
      await enqueue(req);
      const svixId = `msg_${randomUUID()}`;
      const early: string[] = [];
      let providerId = '';
      providerAccepted = async (id, to) => {
        if (to !== email) return;
        providerId = id;
        early.push(await postTo(target, svixId, 'email.delivered', id, to));
      };
      try {
        await drain();
      } finally {
        providerAccepted = undefined;
      }
      return { email, req, svixId, early, providerId, orderId, group };
    };

    it('[H-1] a DELIVERED that outruns markSent is answered RETRY_LATER and ledgers nothing; the redelivered event then stamps VÕS § 55', async () => {
      const r = await sendWithEarlyEvent(webhooks);
      expect(r.early).toEqual(['RETRY_LATER']);
      expect(status(r.req.idempotencyKey)).toBe('SENT');
      expect(field(r.req.idempotencyKey, 'provider_message_id')).toBe(r.providerId);
      expect(ledger(r.svixId)).toBe('0');
      expect(stamped.some((s) => s.orderId === r.orderId)).toBe(false);
      // Svix redelivers the SAME event (same id): it now matches and is applied
      expect(await post(r.svixId, 'email.delivered', r.providerId, r.email)).toBe('APPLIED');
      expect(status(r.req.idempotencyKey)).toBe('DELIVERED');
      expect(groupStatus(r.group.key)).toBe('DELIVERED');
      expect(stamped.filter((s) => s.orderId === r.orderId)).toEqual([{ orderId: r.orderId, recipients: 1 }]);
    });

    it('MUTATION CONTROL: with the old behaviour (no in-flight check) the same early event is ledgered UNKNOWN_MESSAGE, the redelivery is a DUPLICATE and the stamp is lost', async () => {
      class OldStore extends KyselyOutboxStore {
        protected override sendInFlight(): Promise<boolean> {
          return Promise.resolve(false);
        }
      }
      const old = new EmailWebhooks({
        ...webhookDeps,
        store: new OldStore(h.runtime.db, ids, consentLedger(ids)),
      });
      const r = await sendWithEarlyEvent(old);
      expect(r.early).toEqual(['UNKNOWN_MESSAGE']);
      expect(ledger(r.svixId)).toBe('1');
      expect(await postTo(old, r.svixId, 'email.delivered', r.providerId, r.email)).toBe('DUPLICATE');
      expect(status(r.req.idempotencyKey)).toBe('SENT');
      expect(groupStatus(r.group.key)).toBe('PENDING');
      expect(stamped.some((s) => s.orderId === r.orderId)).toBe(false);
    });

    it('[H-1][M-1] an unmatched event is retried for as long as a send of the recipient is in flight (no lease): it is terminal only once the row is SENT or FAILED; a matching recipient with an id is unaffected', async () => {
      const email = `lease.${randomUUID().slice(0, 8)}@example.test`;
      const a = applicant(email);
      const req = request(a, email);
      await enqueue(req);
      try {
        adminSql(
          `UPDATE msg.outbox SET status = 'SENDING', attempts = 1, next_attempt_at = now() + interval '5 minutes' WHERE idempotency_key = '${req.idempotencyKey}'`,
        );
        const svix = `msg_${randomUUID()}`;
        expect(await post(svix, 'email.delivered', 're_unmatched_1', email)).toBe('RETRY_LATER');
        expect(ledger(svix)).toBe('0');
        // the lease expiring (a crashed worker) does not end the window: the send may still have reached the provider
        adminSql(
          `UPDATE msg.outbox SET next_attempt_at = now() - interval '1 minute' WHERE idempotency_key = '${req.idempotencyKey}'`,
        );
        expect(await post(svix, 'email.delivered', 're_unmatched_1', email)).toBe('RETRY_LATER');
        expect(ledger(svix)).toBe('0');
        // the row leaving the in-flight set as FAILED is what bounds the window
        adminSql(
          `UPDATE msg.outbox SET status = 'FAILED', next_attempt_at = NULL, last_error_code = 'IT_CLEANUP' WHERE idempotency_key = '${req.idempotencyKey}'`,
        );
        expect(await post(svix, 'email.delivered', 're_unmatched_1', email)).toBe('UNKNOWN_MESSAGE');
        expect(ledger(svix)).toBe('1');
      } finally {
        adminSql(
          `UPDATE msg.outbox SET status = 'FAILED', next_attempt_at = NULL, last_error_code = 'IT_CLEANUP' WHERE idempotency_key = '${req.idempotencyKey}'`,
        );
      }
    });

    /** A send whose response is lost (the provider recorded the message, the call threw): the row is QUEUED for a retry, with no provider id. */
    const sendWithLostResponse = async () => {
      const email = `lost.${randomUUID().slice(0, 8)}@example.test`;
      const a = applicant(email);
      const { orderId, group } = receiptGroup();
      const req = request(a, email, { group, orderId });
      await enqueue(req);
      mailBehaviour = 'LOST_RESPONSE';
      try {
        await drain();
      } finally {
        mailBehaviour = 'OK';
      }
      return { email, req, orderId, group, providerId: providerIds.get(req.idempotencyKey) ?? '' };
    };

    it('[M-1] a DELIVERED for a send whose response was lost is RETRY_LATER with no ledger row; after the idempotent resend the same Svix id is applied and VOS 55 is stamped', async () => {
      const r = await sendWithLostResponse();
      expect(status(r.req.idempotencyKey)).toBe('QUEUED');
      expect(field(r.req.idempotencyKey, 'provider_message_id')).toBe('<null>');
      const svixId = `msg_${randomUUID()}`;
      expect(await post(svixId, 'email.delivered', r.providerId, r.email)).toBe('RETRY_LATER');
      expect(ledger(svixId)).toBe('0');
      expect(stamped.some((s) => s.orderId === r.orderId)).toBe(false);
      makeDue(r.req.idempotencyKey);
      await drain();
      expect(field(r.req.idempotencyKey, 'provider_message_id')).toBe(r.providerId); // the idempotent resend replays the id
      expect(await post(svixId, 'email.delivered', r.providerId, r.email)).toBe('APPLIED');
      expect(status(r.req.idempotencyKey)).toBe('DELIVERED');
      expect(groupStatus(r.group.key)).toBe('DELIVERED');
      expect(stamped.filter((s) => s.orderId === r.orderId)).toEqual([{ orderId: r.orderId, recipients: 1 }]);
    });

    it('MUTATION CONTROL [M-1]: with the old predicate (a SENDING row under a live lease) the same event is ledgered UNKNOWN_MESSAGE and the redelivery is lost', async () => {
      class OldStore extends KyselyOutboxStore {
        protected override sendInFlight(): Promise<boolean> {
          return Promise.resolve(false); // a QUEUED row is never SENDING under a lease
        }
      }
      const old = new EmailWebhooks({
        ...webhookDeps,
        store: new OldStore(h.runtime.db, ids, consentLedger(ids)),
      });
      const r = await sendWithLostResponse();
      const svixId = `msg_${randomUUID()}`;
      expect(await postTo(old, svixId, 'email.delivered', r.providerId, r.email)).toBe('UNKNOWN_MESSAGE');
      expect(ledger(svixId)).toBe('1');
      expect(stamped.some((s) => s.orderId === r.orderId)).toBe(false);
    });

    /** A SENDING row whose provider id is written by a concurrent `markSent` AFTER the event's id lookup missed and BEFORE the in-flight check. */
    const racingStore = (relookup: boolean) => {
      let lookups = 0;
      class RacingStore extends KyselyOutboxStore {
        constructor(
          private readonly commit: () => Promise<void>,
          db: typeof h.runtime.db,
        ) {
          super(db, ids, consentLedger(ids));
        }
        protected override async afterUnmatchedLookup(): Promise<void> {
          await this.commit();
        }
        protected override lookupByProviderId(
          ...args: Parameters<KyselyOutboxStore['lookupByProviderId']>
        ): ReturnType<KyselyOutboxStore['lookupByProviderId']> {
          lookups += 1;
          return !relookup && lookups > 1 ? Promise.resolve(null) : super.lookupByProviderId(...args);
        }
      }
      return RacingStore;
    };
    const runRace = async (relookup: boolean) => {
      const email = `race.${randomUUID().slice(0, 8)}@example.test`;
      const a = applicant(email);
      const req = request(a, email);
      await enqueue(req);
      adminSql(
        `UPDATE msg.outbox SET status = 'SENDING', attempts = 1, next_attempt_at = now() + interval '5 minutes' WHERE idempotency_key = '${req.idempotencyKey}'`,
      );
      const id = field(req.idempotencyKey, 'id');
      const providerId = `re_race_${randomUUID().slice(0, 8)}`;
      const Racing = racingStore(relookup);
      const racing = new EmailWebhooks({
        ...webhookDeps,
        store: new Racing(() => store.markSent(id, providerId, new Date()), h.runtime.db),
      });
      const svixId = `msg_${randomUUID()}`;
      return { req, svixId, result: await postTo(racing, svixId, 'email.delivered', providerId, email) };
    };

    it('[M-1] READ COMMITTED race: a markSent that commits between the id lookup and the in-flight check does not make the event UNKNOWN; it is applied', async () => {
      const r = await runRace(true);
      expect(r.result).toBe('APPLIED');
      expect(status(r.req.idempotencyKey)).toBe('DELIVERED');
      expect(ledger(r.svixId)).toBe('1');
    });

    it('MUTATION CONTROL [M-1]: without the second lookup the same race ledgers UNKNOWN_MESSAGE', async () => {
      const r = await runRace(false);
      expect(r.result).toBe('UNKNOWN_MESSAGE');
      expect(status(r.req.idempotencyKey)).toBe('SENT');
    });

    it('[F-2] a renderer that throws once is retried with backoff and the row reaches SENT', async () => {
      const a = applicant(`flaky.${randomUUID().slice(0, 8)}@example.test`);
      const req = request(a, 'flaky@example.test', {
        orderId: randomUUID(),
        templateKey: 'receipt.it_test',
        payload: { mode: 'flaky' },
      });
      await enqueue(req);
      await drain();
      expect(sent).toEqual([]);
      expect(status(req.idempotencyKey)).toBe('QUEUED');
      expect(field(req.idempotencyKey, 'last_error_code')).toBe('RENDER_TRANSIENT');
      expect(field(req.idempotencyKey, 'attempts')).toBe('1');
      // [L-3] the throw is logged by error NAME only, never its message
      const thrown = logged.filter(
        (e) => e['event'] === 'OUTBOX_RENDER_THROWN' && e['orderId'] === undefined,
      );
      expect(thrown.at(-1)).toEqual({
        event: 'OUTBOX_RENDER_THROWN',
        outboxId: field(req.idempotencyKey, 'id'),
        templateKey: 'receipt.it_test',
        attempts: 1,
        error: 'Error',
      });
      expect(JSON.stringify(logged)).not.toContain('transient source read failed');
      makeDue(req.idempotencyKey);
      await drain();
      expect(status(req.idempotencyKey)).toBe('SENT');
      expect(sent).toHaveLength(1);
    });

    it('CONTROL [F-2]: a renderer that always throws is requeued every time (never TEMPLATE_INVALID) and dies as SEND_RETRIES_EXHAUSTED only at the end of the budget; an unrenderable built-in key is still TEMPLATE_INVALID', async () => {
      const a = applicant(`alwaysthrows.${randomUUID().slice(0, 8)}@example.test`);
      const req = request(a, 'alwaysthrows@example.test', {
        orderId: randomUUID(),
        templateKey: 'receipt.it_test',
        payload: { mode: 'throws' },
      });
      await enqueue(req);
      await drain();
      expect(status(req.idempotencyKey)).toBe('QUEUED');
      expect(field(req.idempotencyKey, 'last_error_code')).toBe('RENDER_TRANSIENT');
      adminSql(`UPDATE msg.outbox SET attempts = 19 WHERE idempotency_key = '${req.idempotencyKey}'`);
      makeDue(req.idempotencyKey);
      await drain();
      expect(status(req.idempotencyKey)).toBe('FAILED');
      expect(field(req.idempotencyKey, 'last_error_code')).toBe('SEND_RETRIES_EXHAUSTED');
      expect(field(req.idempotencyKey, 'attempts')).toBe('20');
      // a built-in key whose variables do not fit its text is deterministic: terminal at once
      const bad = request(a, 'alwaysthrows@example.test', {
        payload: { university_name: 'Only one variable' },
      });
      await enqueue(bad);
      await drain();
      expect(status(bad.idempotencyKey)).toBe('FAILED');
      expect(field(bad.idempotencyKey, 'last_error_code')).toBe('TEMPLATE_INVALID');
    });

    it('[M-2] a SENDING row already at 20 attempts is failed as a dead row (group closed) and does NOT stop the next batch', async () => {
      const a = applicant(`stuck.${randomUUID().slice(0, 8)}@example.test`);
      const { orderId, group } = receiptGroup();
      const stuck = request(a, 'stuck@example.test', { group, orderId });
      const next = request(a, 'stuck-next@example.test');
      await enqueue(stuck);
      await enqueue(next);
      adminSql(
        `UPDATE msg.outbox SET status = 'SENDING', attempts = 20, next_attempt_at = now() - interval '1 minute' WHERE idempotency_key = '${stuck.idempotencyKey}'`,
      );
      fallbacks.length = 0;
      await drain();
      expect(status(next.idempotencyKey)).toBe('SENT');
      expect(status(stuck.idempotencyKey)).toBe('FAILED');
      expect(field(stuck.idempotencyKey, 'last_error_code')).toBe('SEND_RETRIES_EXHAUSTED');
      expect(field(stuck.idempotencyKey, 'attempts')).toBe('20');
      expect(groupStatus(group.key)).toBe('DELIVERY_BOUNCED_PORTAL_FALLBACK');
      expect(fallbacks).toEqual([group.key]);
    });

    it('CONTROL [M-2]: the OLD claim statement (attempts + 1 on a row at 20) violates the CHECK, which is what aborted every batch', () => {
      const a = applicant(`stuck2.${randomUUID().slice(0, 8)}@example.test`);
      const id = randomUUID();
      adminSql(
        `INSERT INTO msg.outbox (id, idempotency_key, applicant_id, recipient_hmac, channel, purpose, template_key, locale, payload_json, status, attempts, next_attempt_at)
         VALUES ('${id}', 'm2:${id}', '${a}', '${'d'.repeat(64)}', 'EMAIL', 'TRANSACTIONAL', 'msg.portal_check_reminder', 'en', '{}', 'SENDING', 20, now() - interval '1 minute')`,
      );
      try {
        expect(() => adminSql(`UPDATE msg.outbox SET attempts = attempts + 1 WHERE id = '${id}'`)).toThrow(
          /outbox_attempts_check/,
        );
      } finally {
        adminSql(`UPDATE msg.outbox SET status = 'FAILED', next_attempt_at = NULL WHERE id = '${id}'`);
      }
    });

    it('[L-3] a payload key the template does not read is refused at enqueue, for a COPY-U1 key and for a registered renderer key; CONTROL: exactly its own keys enqueue', async () => {
      const a = applicant(`allow.${randomUUID().slice(0, 8)}@example.test`);
      const own = { university_name: 'Test University', uni_portal_url: 'https://portal.example.test' };
      await expect(
        enqueue(request(a, 'allow@example.test', { payload: { ...own, student_name: 'Ayşən Məmmədova' } })),
      ).rejects.toThrow(/does not take a payload key student_name/);
      await expect(
        enqueue(
          request(a, 'allow@example.test', {
            orderId: randomUUID(),
            templateKey: 'receipt.it_test',
            payload: { mode: 'ok', phone: '+994501234567' },
          }),
        ),
      ).rejects.toThrow(/does not take a payload key phone/);
      expect(templates.allowedPayloadKeys('msg.portal_check_reminder')).toEqual(new Set(Object.keys(own)));
      expect(templates.allowedPayloadKeys('receipt.it_test')).toEqual(new Set(['mode']));
      expect(await enqueue(request(a, 'allow@example.test', { payload: own }))).toBe('ENQUEUED');
      expect(
        await enqueue(
          request(a, 'allow@example.test', {
            orderId: randomUUID(),
            templateKey: 'receipt.it_test',
            payload: { mode: 'ok' },
          }),
        ),
      ).toBe('ENQUEUED');
    });

    it('[L-1] a hard bounce that arrives after the row was DELIVERED is not a dead row: no ORDER_MAIL_BOUNCED / RECEIPT_RECIPIENT_UNDELIVERED, no fallback; the address is still suppressed', async () => {
      const email = `latebounce.${randomUUID().slice(0, 8)}@example.test`;
      const a = applicant(email);
      const { orderId, group } = receiptGroup();
      const req = request(a, email, {
        group,
        orderId,
        templateKey: 'receipt.it_test',
        payload: { mode: 'ok' },
      });
      await enqueue(req);
      await drain();
      const providerId = field(req.idempotencyKey, 'provider_message_id');
      expect(await post(`msg_${randomUUID()}`, 'email.delivered', providerId, email)).toBe('APPLIED');
      logged.length = 0;
      fallbacks.length = 0;
      expect(
        await post(`msg_${randomUUID()}`, 'email.bounced', providerId, email, {
          bounce: { type: 'Permanent', subType: 'General' },
        }),
      ).toBe('APPLIED');
      expect(status(req.idempotencyKey)).toBe('DELIVERED');
      expect(logged.filter((e) => e['orderId'] === orderId)).toEqual([]);
      expect(fallbacks).toEqual([]);
      expect(
        adminSql(`SELECT count(*) FROM msg.email_suppression WHERE recipient_hmac = '${hasher.hash(email)}'`),
      ).toBe('1');
      // CONTROL: the same bounce on a row that was only SENT kills it and IS reported
      const email2 = `bounce.${randomUUID().slice(0, 8)}@example.test`;
      const b = applicant(email2);
      const live = receiptGroup();
      const sentRow = request(b, email2, {
        group: live.group,
        orderId: live.orderId,
        templateKey: 'receipt.it_test',
        payload: { mode: 'ok' },
      });
      await enqueue(sentRow);
      await drain();
      logged.length = 0;
      await post(
        `msg_${randomUUID()}`,
        'email.bounced',
        field(sentRow.idempotencyKey, 'provider_message_id'),
        email2,
        {
          bounce: { type: 'Permanent', subType: 'General' },
        },
      );
      expect(status(sentRow.idempotencyKey)).toBe('BOUNCED_HARD');
      expect(
        logged.filter((e) => e['event'] === 'ORDER_MAIL_BOUNCED' && e['orderId'] === live.orderId),
      ).toHaveLength(1);
    });

    it('[L-2] the DELIVERY_PROOF recipient count is the live recipients: a sibling that died before the first delivery is not counted; CONTROL: all-live counts all', async () => {
      const email = `count.${randomUUID().slice(0, 8)}@example.test`;
      const a = applicant(email);
      const { orderId, group } = receiptGroup();
      const mk = (role: 'GUARDIAN' | 'PAYER', mode: 'ok' | 'gone') =>
        request(a, `${role.toLowerCase()}.${orderId.slice(0, 8)}@example.test`, {
          group,
          orderId,
          recipient: { role, email: `${role.toLowerCase()}.${orderId.slice(0, 8)}@example.test` },
          templateKey: 'receipt.it_test',
          payload: { mode },
        });
      const applicantReq = request(a, email, {
        group,
        orderId,
        templateKey: 'receipt.it_test',
        payload: { mode: 'ok' },
      });
      const guardian = mk('GUARDIAN', 'ok');
      const payer = mk('PAYER', 'gone');
      for (const r of [applicantReq, guardian, payer]) await enqueue(r);
      await drain();
      expect(status(payer.idempotencyKey)).toBe('FAILED');
      expect(
        await post(
          `msg_${randomUUID()}`,
          'email.delivered',
          field(applicantReq.idempotencyKey, 'provider_message_id'),
          email,
        ),
      ).toBe('APPLIED');
      expect(stamped.filter((s) => s.orderId === orderId)).toEqual([{ orderId, recipients: 2 }]);
      // control: the all-live group (earlier test, 2 live rows) already counts 2; here three live rows count three
      const live = receiptGroup();
      const trio = ['APPLICANT', 'GUARDIAN', 'PAYER'] as const;
      const rows = trio.map((role) => {
        const to = `${role.toLowerCase()}.${live.orderId.slice(0, 8)}@example.test`;
        return request(a, to, {
          group: live.group,
          orderId: live.orderId,
          recipient: { role, email: to },
          templateKey: 'receipt.it_test',
          payload: { mode: 'ok' },
        });
      });
      for (const r of rows) await enqueue(r);
      await drain();
      const first = rows[0];
      expect(first).toBeDefined();
      await post(
        `msg_${randomUUID()}`,
        'email.delivered',
        field(first?.idempotencyKey ?? '', 'provider_message_id'),
        `applicant.${live.orderId.slice(0, 8)}@example.test`,
      );
      expect(stamped.filter((s) => s.orderId === live.orderId)).toEqual([
        { orderId: live.orderId, recipients: 3 },
      ]);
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
  describe("[T6-M-C3][P4a Q3] a staff message on the student's Telegram chat", () => {
    /** An applicant with a staff message in an active takeover and its outbox row, queued exactly as the ops-api queues it. */
    const staffMessage = async (
      text: string,
      linked = true,
    ): Promise<{ applicant: string; key: string; chat: bigint }> => {
      const applicant_ = applicant(`staff.${randomUUID().slice(0, 8)}@example.test`);
      const chat = BigInt(8_000_000_000 + Math.floor(Math.random() * 900_000_000));
      adminSql(
        `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${STAFF_ADMIN}', 'staff.it@example.test', 'Staff IT', 'STUDENT_SUPPORT') ON CONFLICT (id) DO NOTHING;
         UPDATE identity.applicant SET telegram_chat_id = ${chat}, telegram_linked_at = now() WHERE id = '${applicant_}'`,
      );
      const thread = randomUUID();
      const message = randomUUID();
      adminSql(
        `INSERT INTO msg.conversation_thread (id, applicant_id, human_takeover_active, takeover_started_at, takeover_reason_code) VALUES ('${thread}', '${applicant_}', true, now(), 'STUDENT_REQUEST');
         INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, admin_user_id, idempotency_key)
         VALUES ('${message}', '${thread}', '${applicant_}', 'OPS_CONSOLE', 'OUTBOUND_HUMAN', '${text}', '${STAFF_ADMIN}', 'ops:${message}')`,
      );
      await runTx(h.runtime.db, 'DEFAULT', (trx) =>
        enqueueStaffMessageIn(
          asTxScope(trx),
          { ids, hasher },
          { applicantId: applicant_, conversationMessageId: message },
        ),
      );
      if (linked) chatOf.set(applicant_, chat);
      return { applicant: applicant_, key: `staff-tg:${message}`, chat };
    };

    it('[send] the stored, scrubbed text goes verbatim to the chat the account is linked to NOW; the provider id keeps the row and the Bot API message id, never the chat; sent once', async () => {
      const m = await staffMessage('Please upload your transcript by Friday.');
      tgSent.length = 0;
      await drain();
      expect(tgSent.filter((t) => t.chatId === m.chat).map((t) => t.text)).toEqual([
        'Please upload your transcript by Friday.',
      ]);
      expect(status(m.key)).toBe('SENT');
      const providerId = field(m.key, 'provider_message_id');
      expect(providerId).toMatch(/^tg:[0-9a-f-]{36}:4242$/);
      expect(providerId).not.toContain(String(m.chat));
      tgSent.length = 0;
      await drain();
      expect(tgSent).toEqual([]);
    });

    it('[unlinked at send time] the chat was unlinked between enqueue and send: the row is FAILED / TELEGRAM_UNLINKED and nothing is sent', async () => {
      const m = await staffMessage('too late', false);
      tgSent.length = 0;
      await drain();
      expect([status(m.key), field(m.key, 'last_error_code')]).toEqual(['FAILED', 'TELEGRAM_UNLINKED']);
      expect(tgSent).toEqual([]);
    });

    it('[transient] a 5xx re-queues with backoff and then sends the same text; [blocked] a 403 is terminal (TELEGRAM_REFUSED), not retried', async () => {
      const m = await staffMessage('retry me');
      tgBehaviour = 'TRANSIENT';
      await drain();
      expect([status(m.key), field(m.key, 'last_error_code')]).toEqual(['QUEUED', 'SEND_TRANSIENT']);
      tgBehaviour = 'OK';
      tgSent.length = 0;
      adminSql(
        `UPDATE msg.outbox SET next_attempt_at = now() - interval '1 minute' WHERE idempotency_key = '${m.key}'`,
      );
      await drain();
      expect(status(m.key)).toBe('SENT');
      expect(tgSent.map((t) => t.text)).toContain('retry me');
      const blocked = await staffMessage('blocked student');
      tgBehaviour = 'BLOCKED';
      await drain();
      tgBehaviour = 'OK';
      expect([status(blocked.key), field(blocked.key, 'last_error_code')]).toEqual([
        'FAILED',
        'TELEGRAM_REFUSED',
      ]);
    });

    it('[source gone] a message that no longer exists is FAILED / SOURCE_ERASED; an outbox TELEGRAM row of any other template is FAILED / CHANNEL_NOT_WIRED', async () => {
      const m = await staffMessage('erased soon');
      adminSql(
        `SET session_replication_role = replica; DELETE FROM msg.conversation_message WHERE applicant_id = '${m.applicant}'`,
      );
      const other = applicant(`other.${randomUUID().slice(0, 8)}@example.test`);
      chatOf.set(other, 9_100_000_001n);
      const key = `test:${randomUUID()}`;
      // due since the epoch, as the product stamps a fresh row (`FRESH_ROW_DUE`): the database's `now()` can be ahead of the clock the dispatcher claims by, and the row is then not due yet
      adminSql(
        `INSERT INTO msg.outbox (id, idempotency_key, applicant_id, channel, purpose, recipient_hmac, template_key, locale, payload_json, next_attempt_at)
         VALUES ('${randomUUID()}', '${key}', '${other}', 'TELEGRAM', 'TRANSACTIONAL', '${'c'.repeat(64)}', 'msg.portal_check_reminder', 'en', '{}'::jsonb, 'epoch'::timestamptz)`,
      );
      tgSent.length = 0;
      await drain();
      expect([status(m.key), field(m.key, 'last_error_code')]).toEqual(['FAILED', 'SOURCE_ERASED']);
      expect([status(key), field(key, 'last_error_code')]).toEqual(['FAILED', 'CHANNEL_NOT_WIRED']);
      expect(tgSent).toEqual([]);
    });
  });
});
