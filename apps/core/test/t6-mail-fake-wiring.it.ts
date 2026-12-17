import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError } from '@prometheus/config';
import { loadCoreConfig } from '@prometheus/config/dev';
import { asTxScope, runTx } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { SigningMailFake } from '@prometheus/infra-adapters/local';
import { buildDevAdapters } from '../src/composition/dev.js';
import { completedAccount, openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-A1c][TC-26 section 3] the provider fake answers INTO the harness that sent the mail, in process. Probe: a stand-in for "a dev core
 * listening on the default port" (a counting HTTP server named by MAIL_FAKE_WEBHOOK_URL) receives NOTHING while the IT's own rows still go
 * DELIVERED. CONTROL: the fake wired the old way (a socket POST to that URL) does reach it. Plus the boot rules of the new setting.
 */
describe('[T6-M-A1c][TC-26 s3] mail fake webhook target', () => {
  let h: Harness;
  let devCore: Server;
  let url: string;
  const hits: string[] = [];
  const applicants: string[] = [];

  beforeAll(async () => {
    devCore = createServer((req, res) => {
      hits.push(req.url ?? '');
      req.resume();
      res.writeHead(200).end('{}');
    });
    await new Promise<void>((done) => devCore.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(devCore.address() as AddressInfo).port}/api/v1/webhooks/email/events`;
    h = await openHarness({ MAIL_FAKE_WEBHOOK_URL: url });
  });
  afterAll(async () => {
    for (const id of applicants) adminSql(`DELETE FROM msg.outbox WHERE applicant_id = '${id}'`);
    await h?.close();
    await new Promise((done) => devCore.close(done));
  });

  const envWith = (over: Record<string, string>) => ({ ...process.env, ...over });

  it('PASS: with MAIL_FAKE_WEBHOOK_URL set, the harness still delivers in process: the row goes DELIVERED and the dev core saw 0 requests', async () => {
    const s = await completedAccount(h, 'fake-wiring');
    applicants.push(s.applicantId);
    const to = adminSql(`SELECT personal_email FROM identity.applicant WHERE id = '${s.applicantId}'`);
    const key = `wire:${randomUUID()}`;
    await runTx(h.runtime.db, 'DEFAULT', (trx) =>
      h.runtime.msg.enqueuer.enqueueIn(asTxScope(trx), {
        idempotencyKey: key,
        applicantId: s.applicantId,
        recipient: { role: 'APPLICANT', email: to },
        channel: 'EMAIL',
        purpose: 'TRANSACTIONAL',
        templateKey: 'msg.portal_check_reminder',
        locale: 'en',
        payload: { university_name: 'Wiring University', uni_portal_url: 'https://portal.example.test' },
      }),
    );
    // the integration files share one outbox: drive the dispatcher until THIS row has a provider id (a batch can hold rows of other files first), never a fixed number of rounds
    for (let i = 0; i < 20; i += 1) {
      await h.runtime.msg.dispatcher.runOnce();
      if (adminSql(`SELECT provider_message_id FROM msg.outbox WHERE idempotency_key = '${key}'`) !== '')
        break;
    }
    const status = (): string => adminSql(`SELECT status FROM msg.outbox WHERE idempotency_key = '${key}'`);
    const deadline = Date.now() + 5_000;
    while (status() !== 'DELIVERED' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(status()).toBe('DELIVERED');
    await new Promise((r) => setTimeout(r, 400));
    expect(hits).toEqual([]);
  });

  it('CONTROL: the fake wired the old way (a socket POST to the URL) reaches the dev core', async () => {
    const before = hits.length;
    const fake = new SigningMailFake(
      { send: () => Promise.resolve({ providerMessageId: `re_${randomBytes(4).toString('hex')}` }) },
      { webhookUrl: url, secret: `whsec_${randomBytes(24).toString('base64')}` },
    );
    await fake.send({ to: 'a@example.test', subject: 's', html: 'h', language: 'en', idempotencyKey: 'k' });
    const deadline = Date.now() + 3_000;
    while (hits.length === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(hits.length).toBeGreaterThan(before);
  });

  it('config: the URL is Zod-validated, honoured only when MAIL_FAKE_EVENTS=auto, and `auto` with no target (no URL, no in-process poster) fails the boot', async () => {
    expect(loadCoreConfig(envWith({ MAIL_FAKE_WEBHOOK_URL: url })).mailFake).toEqual({
      events: 'auto',
      webhookUrl: url,
    });
    expect(loadCoreConfig(envWith({ MAIL_FAKE_EVENTS: 'off', MAIL_FAKE_WEBHOOK_URL: url })).mailFake).toEqual(
      {
        events: 'off',
        webhookUrl: undefined,
      },
    );
    expect(() => loadCoreConfig(envWith({ MAIL_FAKE_WEBHOOK_URL: 'ftp://nope' }))).toThrow(ConfigError);
    expect(() => loadCoreConfig(envWith({ MAIL_FAKE_WEBHOOK_URL: 'not a url' }))).toThrow(ConfigError);
    const bare = loadCoreConfig({
      ...envWith({}),
      MAIL_FAKE_EVENTS: 'auto',
      MAIL_FAKE_WEBHOOK_URL: undefined,
    });
    await expect(buildDevAdapters(bare)).rejects.toThrow(/MAIL_FAKE_WEBHOOK_URL/);
    // CONTROL: the server's own port as the default target, or an in-process poster, boots
    for (const wiring of [{ defaultWebhookUrl: 'http://127.0.0.1:8787/x' }, { post: () => undefined }]) {
      const adapters = await buildDevAdapters(bare, wiring);
      await adapters.close();
    }
  });
});
