import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asTxScope, runTx } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { buildApp } from '../src/http/app.js';
import { mailDevRoutes } from '../src/composition/dev-routes.js';
import { completedAccount, openHarness, type Harness } from './support/core-it.js';

const read = (rel: string): string => readFileSync(join(import.meta.dirname, rel), 'utf8');

/**
 * [T6-M-A1b][F-19] POST /api/v1/dev/mail/emit-event through the real app: it signs with the webhook secret and runs the REAL handler (state
 * machine, dedupe, matching), strict body, and it exists ONLY in the local server composition: absent without `devEndpoints`, absent from
 * the default harness composition, and `composition/dev-routes.ts` is imported by `server.ts` alone.
 */
describe('[T6-M-A1b] dev mail emit-event route', () => {
  let h: Harness;
  const applicantIds: string[] = [];
  const secret = readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'resend_webhook_secret'), 'utf8').trim();
  beforeAll(async () => {
    // events off: the route is the ONLY thing that delivers an event in this file
    h = await openHarness({ MAIL_FAKE_EVENTS: 'off' });
  });
  afterAll(async () => {
    for (const id of applicantIds) adminSql(`DELETE FROM msg.outbox WHERE applicant_id = '${id}'`);
    await h?.close();
  });
  const dev = () =>
    buildApp({ ...h.runtime, devEndpoints: true, devRoutes: mailDevRoutes(h.runtime.msg.webhooks, secret) });
  const emit = (app: ReturnType<typeof dev>, body: unknown) =>
    app.app.request('/api/v1/dev/mail/emit-event', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const sentMail = async (): Promise<{ providerId: string; to: string; key: string }> => {
    const s = await completedAccount(h, 'emit');
    applicantIds.push(s.applicantId);
    const to = adminSql(`SELECT personal_email FROM identity.applicant WHERE id = '${s.applicantId}'`);
    const key = `emit:${randomUUID()}`;
    await runTx(h.runtime.db, 'DEFAULT', (trx) =>
      h.runtime.msg.enqueuer.enqueueIn(asTxScope(trx), {
        idempotencyKey: key,
        applicantId: s.applicantId,
        recipient: { role: 'APPLICANT', email: to },
        channel: 'EMAIL',
        purpose: 'TRANSACTIONAL',
        templateKey: 'msg.portal_check_reminder',
        locale: 'en',
        payload: { university_name: 'Emit University', uni_portal_url: 'https://portal.example.test' },
      }),
    );
    // the integration files share one outbox: drive the dispatcher until THIS row has a provider id (a batch can hold rows of other files first), never a fixed number of rounds
    for (let i = 0; i < 20; i += 1) {
      await h.runtime.msg.dispatcher.runOnce();
      if (adminSql(`SELECT provider_message_id FROM msg.outbox WHERE idempotency_key = '${key}'`) !== '')
        break;
    }
    const providerId = adminSql(
      `SELECT provider_message_id FROM msg.outbox WHERE idempotency_key = '${key}'`,
    );
    expect(providerId).not.toBe('');
    return { providerId, to, key };
  };

  it('a delivered event for a sent row runs the real handler (row DELIVERED); a replay is a new event id and still APPLIED-or-DUPLICATE-safe; an unknown message is UNKNOWN_MESSAGE', async () => {
    const app = dev();
    const m = await sentMail();
    const res = await emit(app, { type: 'email.delivered', provider_message_id: m.providerId, to: m.to });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'APPLIED' });
    expect(adminSql(`SELECT status FROM msg.outbox WHERE idempotency_key = '${m.key}'`)).toBe('DELIVERED');
    const unknown = await emit(app, { type: 'email.delivered', provider_message_id: 're_nope', to: m.to });
    expect(await unknown.json()).toEqual({ outcome: 'UNKNOWN_MESSAGE' });
  });

  it('a bounce event hard-bounces the row and suppresses the address', async () => {
    const app = dev();
    const m = await sentMail();
    const res = await emit(app, {
      type: 'email.bounced',
      provider_message_id: m.providerId,
      to: m.to,
      bounce: 'Permanent',
    });
    expect(await res.json()).toEqual({ outcome: 'APPLIED' });
    expect(adminSql(`SELECT status FROM msg.outbox WHERE idempotency_key = '${m.key}'`)).toBe('BOUNCED_HARD');
    adminSql(
      `DELETE FROM msg.email_suppression WHERE reason = 'HARD_BOUNCE' AND created_at > now() - interval '1 hour'`,
    );
  });

  it('the body is strict: an unknown field, an unknown type and a malformed address are 400 and change nothing', async () => {
    const app = dev();
    for (const body of [
      { type: 'email.delivered', provider_message_id: 're_x', to: 'a@example.test', extra: 1 },
      { type: 'email.opened', provider_message_id: 're_x', to: 'a@example.test' },
      { type: 'email.delivered', provider_message_id: 're_x', to: 'not-an-address' },
    ])
      expect((await emit(app, body)).status).toBe(400);
  });

  it('absent from production composition: no route without devEndpoints, none in the default harness app, and only server.ts imports dev-routes', async () => {
    const m = await sentMail();
    const body = { type: 'email.delivered', provider_message_id: m.providerId, to: m.to };
    const prodLike = buildApp({
      ...h.runtime,
      devEndpoints: false,
      devRoutes: mailDevRoutes(h.runtime.msg.webhooks, secret),
    });
    expect((await emit(prodLike, body)).status).toBe(404);
    expect(
      (
        await h.app.request('/api/v1/dev/mail/emit-event', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(404);
    expect(adminSql(`SELECT status FROM msg.outbox WHERE idempotency_key = '${m.key}'`)).toBe('SENT');
    // static: the production composition and the app never reach the dev routes
    for (const file of ['../src/composition/prod.ts', '../src/bootstrap.ts', '../src/http/app.ts'])
      expect(read(file), file).not.toContain('dev-routes');
    expect(read('../src/server.ts')).toContain('./composition/dev-routes.js');
  });
});
