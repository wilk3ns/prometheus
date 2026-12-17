import { createHash, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCoreConfig } from '@prometheus/config/dev';
import { copySha256, copyText, renderCopy } from '@prometheus/copy';
import { pgErrorCode, pgErrorConstraint } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { KyselyTelegramAccounts } from '../src/modules/identity/infra/kysely-telegram-accounts.js';
import { buildApp } from '../src/http/app.js';
import { telegramDevRoutes } from '../src/composition/dev-routes.js';
import { call, completedAccount, openHarness, type Harness, type Session } from './support/core-it.js';

/**
 * [T6-M-A2][TC-19 F-26, F-18][guardrails: Telegram edge media/PII firewall, account binding, STOP, EU AI Act Art. 50(1), U-2 erasure] the
 * @PrometheusEduBot channel on real Postgres, through the real app and the real webhook route, against the recording Telegram fakes.
 */
describe('[T6-M-A2] Telegram bot channel', () => {
  let h: Harness;
  let secret = '';
  const student = () => h.runtime.adapters.telegramFake;
  const ops = () => h.runtime.adapters.opsAlertFake;
  const appOrigin = loadCoreConfig({ ...process.env, CLIENT_IP_HEADER: 'cf-connecting-ip' }).appPublicOrigin;
  const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

  beforeAll(async () => {
    h = await openHarness();
    secret = (await h.runtime.adapters.secrets.getSecret('telegram_webhook_secret')).trim();
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(() => {
    student().reset();
    ops().reset();
  });

  let nextUpdate = randomInt(1_000_000, 900_000_000) * 100;
  const updateId = (): number => (nextUpdate += 1);
  const newChat = (): number => randomInt(1_000_000_000, 2_000_000_000);

  const raw = (
    body: string,
    headers: Record<string, string> = { 'x-telegram-bot-api-secret-token': secret },
  ) =>
    h.app.request('/api/v1/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });
  const post = async (update: unknown, headers?: Record<string, string>) => {
    const res = await raw(JSON.stringify(update), headers);
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  const message = (
    chat: number,
    extra: Record<string, unknown>,
    over: { from?: number; type?: string; lang?: string; id?: number } = {},
  ) => {
    const id = over.id ?? updateId();
    return {
      update_id: id,
      message: {
        message_id: id % 1_000_000,
        date: Math.floor(Date.now() / 1000),
        from: { id: over.from ?? chat, is_bot: false, language_code: over.lang ?? 'en' },
        chat: { id: chat, type: over.type ?? 'private' },
        ...extra,
      },
    };
  };
  const text = (chat: number, body: string, over: Parameters<typeof message>[2] = {}) =>
    message(chat, { text: body }, over);

  const linkToken = async (s: Session): Promise<string> => {
    const r = await call(h, 'POST', '/api/v1/account/telegram-link', { token: s.accessToken, idem: true });
    expect(r.status).toBe(201);
    return new URL(String(r.body['deep_link'])).searchParams.get('start') ?? '';
  };
  const linked = async (tag: string): Promise<{ s: Session; chat: number }> => {
    const s = await completedAccount(h, tag);
    const chat = newChat();
    expect((await post(text(chat, `/start ${await linkToken(s)}`))).status).toBe(200);
    student().reset();
    return { s, chat };
  };

  const unlinkedText = (locale: 'az' | 'ru' | 'en') =>
    renderCopy(locale, 'msg.telegram_unlinked', { portal_url: appOrigin }, { escape: 'none' });

  describe('webhook authentication and framing', () => {
    const update = () => text(newChat(), 'hello');

    it('CONTROL: the correct secret token is accepted', async () => {
      expect((await post(update())).status).toBe(200);
    });

    it('a missing, wrong, empty or near-miss secret token is 401 and nothing is processed', async () => {
      const chat = newChat();
      for (const headers of [
        {},
        { 'x-telegram-bot-api-secret-token': '' },
        { 'x-telegram-bot-api-secret-token': 'wrong' },
        { 'x-telegram-bot-api-secret-token': `${secret}x` },
        { 'x-telegram-bot-api-secret-token': secret.slice(0, -1) },
      ])
        expect((await post(text(chat, 'hello'), headers)).status).toBe(401);
      expect(student().log().messages).toHaveLength(0);
    });

    it('a body over 256 KB is refused before the secret is looked at; a non-JSON body is a 400', async () => {
      const big = JSON.stringify({ update_id: 1, pad: 'x'.repeat(257 * 1024) });
      expect((await raw(big)).status).toBe(413);
      expect((await raw('not json')).status).toBe(400);
    });

    it('a replayed update_id is DUPLICATE: nothing is answered twice, and exactly one dedupe row exists', async () => {
      const chat = newChat();
      const u = text(chat, 'hello');
      expect((await post(u)).json).toEqual({ outcome: 'PROCESSED' });
      expect((await post(u)).json).toEqual({ outcome: 'DUPLICATE' });
      expect(student().log().messages).toHaveLength(1);
      expect(
        adminSql(`SELECT count(*) FROM msg.telegram_update_dedupe WHERE update_id = ${u.update_id}`),
      ).toBe('1');
    });

    it('a processing failure is a 5xx, drops the claim, and Telegram`s retry of the same update_id is processed', async () => {
      const chat = newChat();
      const u = text(chat, 'hello');
      student().failNextSends(1);
      expect((await post(u)).status).toBeGreaterThanOrEqual(500);
      expect(
        adminSql(`SELECT count(*) FROM msg.telegram_update_dedupe WHERE update_id = ${u.update_id}`),
      ).toBe('0');
      expect((await post(u)).json).toEqual({ outcome: 'PROCESSED' });
      expect(student().log().messages).toHaveLength(1);
    });

    it('[M-A3a ruling 2] a permanently refused update records its undeliverable_class (403 FORBIDDEN, 400 BAD_REQUEST); CONTROL: a processed update records none', async () => {
      const chat = newChat();
      const forbidden = text(chat, 'hello');
      student().failNextSends(1, 403);
      expect((await post(forbidden)).json).toEqual({ outcome: 'UNDELIVERABLE' });
      const bad = text(chat, 'again');
      student().failNextSends(1, 400);
      expect((await post(bad)).json).toEqual({ outcome: 'UNDELIVERABLE' });
      const ok = text(chat, 'fine');
      expect((await post(ok)).json).toEqual({ outcome: 'PROCESSED' });
      const cls = (id: number): string =>
        adminSql(
          `SELECT coalesce(undeliverable_class, 'NULL') FROM msg.telegram_update_dedupe WHERE update_id = ${id}`,
        );
      expect(cls(forbidden.update_id)).toBe('FORBIDDEN');
      expect(cls(bad.update_id)).toBe('BAD_REQUEST');
      expect(cls(ok.update_id)).toBe('NULL');
    });

    it('[F4] a crash mid-dispatch leaves a claim that a retry AFTER the lease processes; CONTROLS: a retry inside the lease and a retry of a COMPLETED update are DUPLICATE', async () => {
      const chat = newChat();
      const crashed = text(chat, 'hello');
      adminSql(
        `INSERT INTO msg.telegram_update_dedupe (update_id, received_at) VALUES (${crashed.update_id}, now() - interval '121 seconds')`,
      );
      expect((await post(crashed)).json).toEqual({ outcome: 'PROCESSED' }); // lease expired: taken over
      expect(
        adminSql(
          `SELECT (completed_at IS NOT NULL)::text FROM msg.telegram_update_dedupe WHERE update_id = ${crashed.update_id}`,
        ),
      ).toBe('true'); // completed after the successful dispatch
      expect((await post(crashed)).json).toEqual({ outcome: 'DUPLICATE' }); // a completed update is never taken over again
      const inside = text(chat, 'hello again');
      adminSql(
        `INSERT INTO msg.telegram_update_dedupe (update_id, received_at) VALUES (${inside.update_id}, now() - interval '30 seconds')`,
      );
      expect((await post(inside)).json).toEqual({ outcome: 'DUPLICATE' }); // still inside the lease: the first delivery may be running
      const doneLong = text(chat, 'done long ago');
      adminSql(
        `INSERT INTO msg.telegram_update_dedupe (update_id, received_at, completed_at) VALUES (${doneLong.update_id}, now() - interval '3 hours', now() - interval '3 hours')`,
      );
      expect((await post(doneLong)).json).toEqual({ outcome: 'DUPLICATE' });
    });

    it('the 60 s sweep purges dedupe rows older than 7 days and keeps the recent ones', async () => {
      const old = randomInt(1, 900_000_000);
      const fresh = old + 1;
      adminSql(
        `INSERT INTO msg.telegram_update_dedupe (update_id, received_at) VALUES (${old}, now() - interval '8 days'), (${fresh}, now() - interval '6 days')`,
      );
      const report = await h.runtime.msg.purgeTelegram();
      expect(report.updates).toBeGreaterThanOrEqual(1);
      expect(adminSql(`SELECT count(*) FROM msg.telegram_update_dedupe WHERE update_id = ${old}`)).toBe('0');
      expect(adminSql(`SELECT count(*) FROM msg.telegram_update_dedupe WHERE update_id = ${fresh}`)).toBe(
        '1',
      );
      const sweep = await h.runtime.sweep();
      expect(sweep['telegramPurge']).toBeDefined();
      expect(sweep['telegramPurgeError']).toBeUndefined();
    });
  });

  describe('unlinked chats: a static answer, 0 stored rows, 0 counselor turns', () => {
    it('a text from a chat that was never linked gets msg.telegram_unlinked verbatim and stores nothing', async () => {
      const chat = newChat();
      const before = adminSql('SELECT count(*) FROM msg.conversation_message');
      await post(text(chat, 'Can I get a scholarship?', { lang: 'ru' }));
      expect(student().log().messages).toEqual([
        expect.objectContaining({ chatId: String(chat), text: unlinkedText('ru') }),
      ]);
      expect(adminSql('SELECT count(*) FROM msg.conversation_message')).toBe(before);
    });
  });

  describe('account link: /start <token>', () => {
    it('[T7 M-B5 (4)] the link state is readable and the link can be removed: GET shows linked + when, DELETE unlinks (idempotent, token voided), another account is untouched, no session is 401', async () => {
      const { s, chat } = await linked('tg-unlink');
      const other = await linked('tg-unlink-other');
      const read = (t: Session) => call(h, 'GET', '/api/v1/account/telegram-link', { token: t.accessToken });
      const before = await read(s);
      expect(before.status).toBe(200);
      expect(before.body).toMatchObject({ linked: true });
      expect(Date.parse(String(before.body['linked_at']))).toBeGreaterThan(0);
      expect(JSON.stringify(before.body)).not.toContain(String(chat));
      const minted = await call(h, 'POST', '/api/v1/account/telegram-link', {
        token: s.accessToken,
        idem: true,
      });
      expect(minted.status).toBe(201);
      for (let i = 0; i < 2; i++) {
        const gone = await call(h, 'DELETE', '/api/v1/account/telegram-link', { token: s.accessToken });
        expect([gone.status, gone.body]).toEqual([200, { linked: false, linked_at: null }]);
      }
      expect((await read(s)).body).toEqual({ linked: false, linked_at: null });
      expect(
        adminSql(
          `SELECT telegram_chat_id IS NULL AND telegram_link_token_sha256 IS NULL FROM identity.applicant WHERE id = '${s.applicantId}'`,
        ),
      ).toBe('t');
      // CONTROL: the other account keeps its chat
      expect((await read(other.s)).body).toMatchObject({ linked: true });
      expect((await call(h, 'GET', '/api/v1/account/telegram-link', {})).status).toBe(401);
      expect((await call(h, 'DELETE', '/api/v1/account/telegram-link', {})).status).toBe(401);
    });

    it('CONTROL: a live token binds the chat in one CAS, consumes the token, and the first turn is welcome + AI disclosure, verbatim, in the stored locale', async () => {
      const s = await completedAccount(h, 'tg-link');
      const minted = await call(h, 'POST', '/api/v1/account/telegram-link', {
        token: s.accessToken,
        idem: true,
      });
      expect(minted.status).toBe(201);
      // the mint's TTL is 10 minutes (ENG-T6 section 4)
      const ttlS = (Date.parse(String(minted.body['expires_at'])) - Date.now()) / 1000;
      expect(ttlS).toBeGreaterThan(9 * 60);
      expect(ttlS).toBeLessThanOrEqual(10 * 60);
      const token = new URL(String(minted.body['deep_link'])).searchParams.get('start') ?? '';
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const chat = newChat();
      await post(text(chat, `/start ${token}`));
      expect(
        student()
          .log()
          .messages.map((m) => m.text),
      ).toEqual([
        renderCopy('en', 'msg.welcome', { first_name: 'Aysel' }, { escape: 'none' }),
        copyText('en', 'msg.counselor_ai_disclosure'),
      ]);
      expect(
        adminSql(
          `SELECT telegram_chat_id::text || '|' || (telegram_linked_at IS NOT NULL) || '|' || coalesce(telegram_link_token_sha256, 'null') || '|' || coalesce(telegram_link_expires_at::text, 'null') FROM identity.applicant WHERE id = '${s.applicantId}'`,
        ),
      ).toBe(`${chat}|true|null|null`);
      expect(
        adminSql(
          `SELECT ai_disclosure_shown_at IS NOT NULL FROM msg.conversation_thread WHERE applicant_id = '${s.applicantId}'`,
        ),
      ).toBe('t');
      // single use: the same token from ANOTHER chat is refused
      student().reset();
      const other = newChat();
      await post(text(other, `/start ${token}`));
      expect(
        student()
          .log()
          .messages.map((m) => m.text),
      ).toEqual([unlinkedText('en')]);
      expect(adminSql(`SELECT telegram_chat_id FROM identity.applicant WHERE id = '${s.applicantId}'`)).toBe(
        String(chat),
      );
    });

    it('[M-A2 carry] only the chat`s own unique constraint means CHAT_TAKEN: another unique violation of the redeem UPDATE is rethrown; CONTROL: a real duplicate chat is CHAT_TAKEN', async () => {
      const accounts = new KyselyTelegramAccounts(h.runtime.db);
      const [a, b, c] = [
        await completedAccount(h, 'tg-uq-a'),
        await completedAccount(h, 'tg-uq-b'),
        await completedAccount(h, 'tg-uq-c'),
      ];
      const [ta, tb, tc] = [await linkToken(a), await linkToken(b), await linkToken(c)];
      const chatA = 5_000_000_000 + newChat();
      // a probe index that only rows of THIS test can violate: the second redemption collides on IT, not on telegram_chat_id. Its predicate is the exact range this test draws from (5e9 + newChat(), so [6e9, 7e9)); other files
      // link chats from 7e9 up (t6-mc3-p4-resolution) and 8e9 up (t6-msg-outbox) and leave their rows in the shared database, which a bare `>= 5e9` predicate would have swept in
      try {
        adminSql(
          `CREATE UNIQUE INDEX probe_tg_other_unique ON identity.applicant ((telegram_link_token_sha256 IS NULL)) WHERE telegram_chat_id >= 6000000000 AND telegram_chat_id < 7000000000`,
        );
        try {
          expect(await accounts.redeemLinkToken(sha(ta), BigInt(chatA))).toMatchObject({
            applicantId: a.applicantId,
          });
          await expect(
            accounts.redeemLinkToken(sha(tb), BigInt(5_000_000_000 + newChat())),
          ).rejects.toSatisfy(
            (e: unknown) => pgErrorCode(e) === '23505' && pgErrorConstraint(e) === 'probe_tg_other_unique',
          );
        } finally {
          adminSql('DROP INDEX identity.probe_tg_other_unique');
        }
        expect(await accounts.redeemLinkToken(sha(tc), BigInt(chatA))).toBe('CHAT_TAKEN'); // the chat of `a`
      } finally {
        // a rerun on a persistent database must not meet this run's linked chats (the probe index is keyed on them)
        adminSql('DROP INDEX IF EXISTS identity.probe_tg_other_unique');
        adminSql(
          `UPDATE identity.applicant SET telegram_chat_id = NULL, telegram_linked_at = NULL WHERE id IN ('${a.applicantId}', '${b.applicantId}', '${c.applicantId}')`,
        );
      }
    });

    it('an expired token is refused and an unknown one too (the static text, 0 rows changed)', async () => {
      const s = await completedAccount(h, 'tg-expired');
      const token = await linkToken(s);
      adminSql(
        `UPDATE identity.applicant SET telegram_link_expires_at = now() - interval '1 second' WHERE id = '${s.applicantId}'`,
      );
      // one static reply per chat per 10 minutes: the unknown token comes from a second chat
      await post(text(newChat(), `/start ${token}`));
      await post(text(newChat(), `/start ${'A'.repeat(43)}`));
      expect(
        student()
          .log()
          .messages.map((m) => m.text),
      ).toEqual([unlinkedText('en'), unlinkedText('en')]);
      expect(
        adminSql(`SELECT telegram_chat_id IS NULL FROM identity.applicant WHERE id = '${s.applicantId}'`),
      ).toBe('t');
    });

    it('a chat already bound to another account (23505) is refused with the static text, and the second token is not consumed', async () => {
      const first = await linked('tg-bound-a');
      const second = await completedAccount(h, 'tg-bound-b');
      const token = await linkToken(second);
      await post(text(first.chat, `/start ${token}`));
      expect(
        student()
          .log()
          .messages.map((m) => m.text),
      ).toEqual([unlinkedText('en')]);
      expect(
        adminSql(
          `SELECT telegram_chat_id IS NULL FROM identity.applicant WHERE id = '${second.applicantId}'`,
        ),
      ).toBe('t');
      expect(
        adminSql(
          `SELECT telegram_link_token_sha256 = '${sha(token)}' FROM identity.applicant WHERE id = '${second.applicantId}'`,
        ),
      ).toBe('t');
      expect(
        adminSql(`SELECT telegram_chat_id FROM identity.applicant WHERE id = '${first.s.applicantId}'`),
      ).toBe(String(first.chat));
    });

    it('[F1] the welcome send fails after the token was consumed: Telegram retries the same update and the student gets the welcome and the disclosure, not "unlinked"', async () => {
      const s = await completedAccount(h, 'tg-start-retry');
      const token = await linkToken(s);
      const chat = newChat();
      const update = text(chat, `/start ${token}`);
      student().failNextSends(1);
      expect((await post(update)).status).toBe(500);
      expect(adminSql(`SELECT telegram_chat_id FROM identity.applicant WHERE id = '${s.applicantId}'`)).toBe(
        String(chat),
      );
      expect((await post(update)).status).toBe(200);
      const texts = student()
        .log()
        .messages.map((m) => m.text);
      expect(texts).toHaveLength(2);
      expect(texts).not.toContain(unlinkedText('en'));
      expect(texts[1]).toBe(copyText('en', 'msg.counselor_ai_disclosure'));
    });

    it('/start only works from the student`s OWN private chat: a mismatched sender and a group never touch the token', async () => {
      const s = await completedAccount(h, 'tg-own-chat');
      const token = await linkToken(s);
      const chat = newChat();
      await post(text(chat, `/start ${token}`, { from: chat + 1 }));
      expect(
        student()
          .log()
          .messages.map((m) => m.text),
      ).toEqual([unlinkedText('en')]);
      const group = await post(
        text(-1_000_000_000_001, `/start ${token}`, { type: 'supergroup', from: chat }),
      );
      expect(group.json).toEqual({ outcome: 'IGNORED' });
      expect(
        adminSql(
          `SELECT telegram_link_token_sha256 = '${sha(token)}' FROM identity.applicant WHERE id = '${s.applicantId}'`,
        ),
      ).toBe('t');
      expect(
        adminSql(`SELECT telegram_chat_id IS NULL FROM identity.applicant WHERE id = '${s.applicantId}'`),
      ).toBe('t');
      // CONTROL: from the own private chat the very same token links
      await post(text(chat, `/start ${token}`));
      expect(adminSql(`SELECT telegram_chat_id FROM identity.applicant WHERE id = '${s.applicantId}'`)).toBe(
        String(chat),
      );
    });
  });

  describe('text turns: scrubbed before the database and before the counselor', () => {
    it('card, IBAN, FIN and passport never reach msg.*; the stored message is the scrubbed one, once per update', async () => {
      const { s, chat } = await linked('tg-scrub');
      const rawText =
        'card 4111 1111 1111 1111 iban AZ21NABZ00000000137010001944 fin 5ARXXK7 passport AA1234567 when is the WUT deadline?';
      const u = text(chat, rawText);
      await post(u);
      await post(u);
      const stored = adminSql(
        `SELECT content_scrubbed FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}' AND direction = 'INBOUND'`,
      );
      expect(stored).toBe('card [CARD] iban [IBAN] fin [FIN] passport [PASSPORT] when is the WUT deadline?');
      // only THIS update's rows: a table-wide `LIKE '%4111%'` also matches any id, hash or timestamp of the other files that share the database
      const mine: ReadonlyArray<[string, string]> = [
        ['msg.conversation_message', `t.applicant_id = '${s.applicantId}'`],
        ['msg.conversation_thread', `t.applicant_id = '${s.applicantId}'`],
        ['msg.outbox', `t.applicant_id = '${s.applicantId}'`],
        ['msg.telegram_update_dedupe', `t.update_id = ${u.update_id}`],
      ];
      for (const piece of ['4111', 'NABZ0000', '5ARXXK7', 'AA1234567'])
        for (const [table, own] of mine)
          expect(
            adminSql(`SELECT count(*) FROM ${table} t WHERE ${own} AND t::text LIKE '%${piece}%'`),
            `${table} ${piece}`,
          ).toBe('0');
      expect(
        adminSql(
          `SELECT string_agg(channel || '|' || direction || '|' || pii_scrubbed || '|' || is_ai_generated, ',' ORDER BY created_at, direction DESC) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}'`,
        ),
      ).toBe('TELEGRAM|INBOUND|true|false,TELEGRAM|SYSTEM|true|false');
      // M-B1: the counselor answers; with no cassette for this question (replay never improvises) it is the verbatim static fallback, once per update
      expect(
        student()
          .log()
          .messages.map((m) => m.text),
      ).toEqual([copyText('en', 'msg.counselor_fallback')]);
    });
  });

  describe('[M-B1 hardening] per-chat flood limits over the real limiter', () => {
    it('the 21st update of a minute from one chat is RATE_LIMITED (200, nothing claimed); another chat is unaffected', async () => {
      const chat = newChat();
      for (let i = 0; i < 20; i += 1)
        expect((await post(text(chat, `q ${i}`))).json['outcome']).toBe('PROCESSED');
      const over = text(chat, 'q 21');
      expect(await post(over)).toEqual({ status: 200, json: { outcome: 'RATE_LIMITED' } });
      expect(
        adminSql(`SELECT count(*) FROM msg.telegram_update_dedupe WHERE update_id = ${over.update_id}`),
      ).toBe('0');
      expect((await post(text(newChat(), 'hello'))).json['outcome']).toBe('PROCESSED');
    });

    it('an unlinked chat gets one static reply per 10 minutes: its 20 texts are answered once', async () => {
      const chat = newChat();
      for (let i = 0; i < 5; i += 1) await post(text(chat, `hello ${i}`));
      expect(
        student()
          .log()
          .messages.filter((m) => m.chatId === String(chat)),
      ).toHaveLength(1);
    });
  });

  describe('the synchronous media firewall', () => {
    const MEDIA: ReadonlyArray<[string, Record<string, unknown>]> = [
      [
        'photo',
        {
          photo: [{ file_id: 'AgACAgIAAxkB', file_unique_id: 'u', width: 1, height: 1 }],
          caption: 'canary passport page',
        },
      ],
      [
        'document',
        { document: { file_id: 'BQACAgIAAxkB', file_unique_id: 'u' }, caption: 'canary transcript' },
      ],
      ['voice', { voice: { file_id: 'AwACAgIAAxkB', file_unique_id: 'u', duration: 3 } }],
      [
        'video_note',
        { video_note: { file_id: 'DQACAgIAAxkB', file_unique_id: 'u', length: 1, duration: 1 } },
      ],
      ['contact', { contact: { phone_number: '+994501234567', first_name: 'Canary' } }],
      ['location', { location: { latitude: 40.4093, longitude: 49.8671 } }],
      ['sticker', { sticker: { file_id: 'CAACAgIAAxkB', file_unique_id: 'u', type: 'regular' } }],
      ['passport_data', { passport_data: { data: [], credentials: {} } }],
      ['paid_media', { paid_media: { star_count: 1, paid_media: [] } }],
    ];

    it.each(MEDIA)(
      '[%s] from a linked student: deleted (best effort), nothing stored or logged, the reply is msg.telegram_media_blocked with a 15 min single-use #t= fragment link',
      async (_kind, extra) => {
        const { s, chat } = await linked(`tg-media-${_kind}`);
        const u = message(chat, extra);
        const beforeMessages = adminSql('SELECT count(*) FROM msg.conversation_message');
        const res = await post(u);
        expect(res.json).toEqual({ outcome: 'PROCESSED' });
        const log = student().log();
        expect(log.deleted).toEqual([{ chatId: String(chat), messageId: u.message.message_id }]);
        const reply = log.messages[0]?.text ?? '';
        expect(log.messages).toHaveLength(1);
        const link = /(https?:\/\/\S+)/.exec(reply)?.[1] ?? '';
        const url = new URL(link);
        expect(url.pathname).toBe('/vault/upload');
        expect(url.search).toBe('');
        const token = url.hash.replace(/^#t=/, '');
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(reply).toBe(
          renderCopy('en', 'msg.telegram_media_blocked', { upload_url: link }, { escape: 'none' }),
        );
        // the minted row: the HASH of the token, this applicant, a life of at most 15 minutes, unspent
        expect(
          adminSql(
            `SELECT (expires_at - created_at) <= interval '15 minutes' AND (expires_at - now()) > interval '14 minutes' AND consumed_at IS NULL FROM msg.vault_upload_deeplink WHERE token_hash = '${sha(token)}' AND applicant_id = '${s.applicantId}'`,
          ),
        ).toBe('t');
        // 0 bytes stored: no message row, no caption, no file id, no phone number anywhere in msg.*
        expect(adminSql('SELECT count(*) FROM msg.conversation_message')).toBe(beforeMessages);
        for (const canary of ['canary', 'AgACAgIAAxkB', 'BQACAgIAAxkB', '+994501234567', '49.8671'])
          for (const table of [
            'msg.conversation_message',
            'msg.conversation_thread',
            'msg.telegram_update_dedupe',
            'msg.vault_upload_deeplink',
            'msg.outbox',
          ])
            expect(
              adminSql(`SELECT count(*) FROM ${table} t WHERE t::text ILIKE '%${canary}%'`),
              `${table} ${canary}`,
            ).toBe('0');
      },
    );

    it('an EDITED message with media is firewalled exactly like a new one; an edited TEXT is ignored', async () => {
      const { chat } = await linked('tg-media-edited');
      const id = updateId();
      const base = message(chat, { photo: [{ file_id: 'x' }], edit_date: 1 }, { id }).message;
      expect((await post({ update_id: id, edited_message: base })).json).toEqual({ outcome: 'PROCESSED' });
      expect(student().log().deleted).toHaveLength(1);
      expect(student().log().messages[0]?.text).toContain('#t=');
      const editedText = message(chat, { text: 'edited', edit_date: 1 }).message;
      expect((await post({ update_id: updateId(), edited_message: editedText })).json).toEqual({
        outcome: 'IGNORED',
      });
    });

    it('media from an unlinked chat is deleted and answered with the static unlinked text (no link is minted for nobody)', async () => {
      const chat = newChat();
      const before = adminSql('SELECT count(*) FROM msg.vault_upload_deeplink');
      await post(message(chat, { document: { file_id: 'x' } }));
      expect(student().log().deleted).toHaveLength(1);
      expect(
        student()
          .log()
          .messages.map((m) => m.text),
      ).toEqual([unlinkedText('en')]);
      expect(adminSql('SELECT count(*) FROM msg.vault_upload_deeplink')).toBe(before);
    });

    it('media in a group is IGNORED: no delete, no reply', async () => {
      const res = await post(
        message(-1_000_000_000_002, { photo: [{ file_id: 'x' }] }, { type: 'supergroup', from: newChat() }),
      );
      expect(res.json).toEqual({ outcome: 'IGNORED' });
      expect(student().log()).toEqual({ messages: [], deleted: [], answers: [] });
    });

    it('a failing deleteMessage never blocks the reply', async () => {
      const { chat } = await linked('tg-media-delete-fails');
      student().failDeletes(true);
      await post(message(chat, { photo: [{ file_id: 'x' }] }));
      expect(student().log().deleted).toHaveLength(0);
      expect(student().log().messages).toHaveLength(1);
    });

    it('[M-A2-6] a flood past 10 live links keeps deleting and keeps replying: the 11th and 12th replies carry the upload page, no token', async () => {
      const { s, chat } = await linked('tg-media-flood');
      for (let i = 0; i < 12; i += 1) await post(message(chat, { photo: [{ file_id: 'x' }] }));
      expect(
        adminSql(`SELECT count(*) FROM msg.vault_upload_deeplink WHERE applicant_id = '${s.applicantId}'`),
      ).toBe('10');
      expect(student().log().deleted).toHaveLength(12);
      const replies = student()
        .log()
        .messages.map((m) => m.text);
      expect(replies).toHaveLength(12);
      expect(replies.filter((t) => t.includes('#t='))).toHaveLength(10);
      expect(
        replies.slice(10).every((t) => t.includes(`${appOrigin}/vault/upload`) && !t.includes('#t=')),
      ).toBe(true);
    });

    it('[M-A2-6] the cap holds under concurrent deliveries (an advisory lock per applicant): 18 simultaneous photos mint exactly 10 links (18 stays under the 20 updates/min chat limit)', async () => {
      const { s, chat } = await linked('tg-media-race');
      await Promise.all(Array.from({ length: 18 }, () => post(message(chat, { photo: [{ file_id: 'x' }] }))));
      expect(
        adminSql(`SELECT count(*) FROM msg.vault_upload_deeplink WHERE applicant_id = '${s.applicantId}'`),
      ).toBe('10');
      expect(student().log().messages).toHaveLength(18);
    });
  });

  describe('the vault upload deep link (single use, the token only routes)', () => {
    const mint = async (chat: number): Promise<string> => {
      await post(message(chat, { photo: [{ file_id: 'x' }] }));
      const reply = student().log().messages.at(-1)?.text ?? '';
      return new URL(/(https?:\/\/\S+)/.exec(reply)?.[1] ?? '').hash.replace(/^#t=/, '');
    };
    const redeem = (s: Session, token: string) =>
      call(h, 'POST', '/api/v1/vault/upload-links/redeem', { token: s.accessToken, body: { token } });

    it('the owner redeems once (route VAULT_UPLOAD), then the spent token is 410 LINK_GONE', async () => {
      const { s, chat } = await linked('tg-redeem');
      const token = await mint(chat);
      const first = await redeem(s, token);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ route: 'VAULT_UPLOAD' });
      expect((await redeem(s, token)).status).toBe(410);
    });

    it('another account and an unknown token are the same uniform 404; the owner`s token is still redeemable afterwards', async () => {
      const { s, chat } = await linked('tg-redeem-owner');
      const stranger = await completedAccount(h, 'tg-redeem-stranger');
      const token = await mint(chat);
      const foreign = await redeem(stranger, token);
      const unknown = await redeem(stranger, 'B'.repeat(43));
      const malformed = await redeem(stranger, 'short');
      expect([foreign.status, unknown.status, malformed.status]).toEqual([404, 404, 404]);
      expect({ ...foreign.body, trace_id: null }).toEqual({ ...unknown.body, trace_id: null });
      expect((await redeem(s, token)).status).toBe(200);
    });

    it('an expired token of your own is 410, not 200; redeeming needs a session', async () => {
      const { s, chat } = await linked('tg-redeem-expired');
      const token = await mint(chat);
      adminSql(
        `UPDATE msg.vault_upload_deeplink SET created_at = now() - interval '20 minutes', expires_at = now() - interval '5 minutes' WHERE token_hash = '${sha(token)}'`,
      );
      expect((await redeem(s, token)).status).toBe(410);
      expect((await call(h, 'POST', '/api/v1/vault/upload-links/redeem', { body: { token } })).status).toBe(
        401,
      );
    });

    it('the sweep purges links a day past expiry and keeps live ones', async () => {
      const { s } = await linked('tg-redeem-purge');
      const old = 'o'.repeat(64).replace(/o/g, '0');
      adminSql(
        `INSERT INTO msg.vault_upload_deeplink (token_hash, applicant_id, created_at, expires_at) VALUES ('${old}', '${s.applicantId}', now() - interval '3 days', now() - interval '3 days' + interval '10 minutes')`,
      );
      await h.runtime.msg.purgeTelegram();
      expect(adminSql(`SELECT count(*) FROM msg.vault_upload_deeplink WHERE token_hash = '${old}'`)).toBe(
        '0',
      );
    });
  });

  describe('STOP: marketing consent revoked across channels in <= 60 s', () => {
    const grantAll = async (s: Session) => {
      const r = await call(h, 'PUT', '/api/v1/account/consents', {
        token: s.accessToken,
        body: {
          locale: 'en',
          consents: (['telegram', 'whatsapp', 'email'] as const).map((c) => ({
            kind: `MARKETING_${c.toUpperCase()}`,
            granted: true,
            copy_key: `auth.consent.marketing_${c}`,
            copy_sha256: copySha256('en', `auth.consent.marketing_${c}`),
          })),
        },
      });
      expect(r.status).toBe(200);
    };
    const latest = (applicant: string, kind: string): string =>
      adminSql(
        `SELECT granted || '|' || copy_key || '|' || copy_sha256 || '|' || locale FROM identity.consent_record WHERE applicant_id = '${applicant}' AND consent_kind = '${kind}' ORDER BY created_at DESC, id DESC LIMIT 1`,
      );
    const queueMarketing = (applicant: string, channel: 'EMAIL' | 'TELEGRAM'): string => {
      const id = randomUUID();
      adminSql(
        `INSERT INTO msg.outbox (id, idempotency_key, applicant_id, recipient_role, channel, purpose, recipient_hmac, template_key, locale, payload_json, list_unsubscribe, next_attempt_at)
         VALUES ('${id}', 'stop:${id}', '${applicant}', 'APPLICANT', '${channel}', 'MARKETING', '${'a'.repeat(64)}', 'msg.portal_check_reminder', 'en', '{"university_name":"U","uni_portal_url":"https://p.example.test"}', ${channel === 'EMAIL'}, now() + interval '1 day')`,
      );
      return id;
    };

    it.each(['STOP', '/stop', 'DAYANDIR', 'СТОП'])(
      '"%s" withdraws the Telegram, WhatsApp and e-mail marketing consents (binding the withdrawn grant`s copy triple), suppresses queued marketing on every channel, and replies msg.marketing_unsubscribed',
      async (word) => {
        const { s, chat } = await linked(`tg-stop-${word.length}`);
        await grantAll(s);
        const mail = queueMarketing(s.applicantId, 'EMAIL');
        const telegram = queueMarketing(s.applicantId, 'TELEGRAM');
        await post(text(chat, word));
        for (const c of ['TELEGRAM', 'WHATSAPP', 'EMAIL'])
          expect(latest(s.applicantId, `MARKETING_${c}`)).toBe(
            `false|auth.consent.marketing_${c.toLowerCase()}|${copySha256('en', `auth.consent.marketing_${c.toLowerCase()}` as 'auth.consent.marketing_email')}|en`,
          );
        for (const id of [mail, telegram])
          expect(adminSql(`SELECT status FROM msg.outbox WHERE id = '${id}'`)).toBe('SUPPRESSED');
        expect(
          student()
            .log()
            .messages.map((m) => m.text),
        ).toEqual([copyText('en', 'msg.marketing_unsubscribed')]);
      },
    );

    it('CONTROL: a sentence containing "stop" revokes nothing; a second STOP writes no second withdrawal; another applicant is untouched', async () => {
      const mine = await linked('tg-stop-control-a');
      const theirs = await linked('tg-stop-control-b');
      await grantAll(mine.s);
      await grantAll(theirs.s);
      await post(text(mine.chat, 'please do not stop my application'));
      expect(latest(mine.s.applicantId, 'MARKETING_EMAIL').startsWith('true|')).toBe(true);
      await post(text(mine.chat, 'STOP'));
      await post(text(mine.chat, 'STOP'));
      expect(
        adminSql(
          `SELECT count(*) FROM identity.consent_record WHERE applicant_id = '${mine.s.applicantId}' AND consent_kind = 'MARKETING_EMAIL' AND granted = false`,
        ),
      ).toBe('1');
      expect(latest(theirs.s.applicantId, 'MARKETING_EMAIL').startsWith('true|')).toBe(true);
      // both STOPs were acknowledged
      expect(
        student()
          .log()
          .messages.filter((m) => m.text === copyText('en', 'msg.marketing_unsubscribed')),
      ).toHaveLength(2);
    });
  });

  describe('signed callback_query data', () => {
    const callback = (chat: number, data: string) => ({
      update_id: updateId(),
      callback_query: {
        id: `cb-${randomUUID().slice(0, 8)}`,
        from: { id: chat },
        message: { message_id: 5, chat: { id: chat, type: 'private' } },
        data,
      },
    });

    it('a forged or unsigned value runs nothing and is still answered (the spinner stops); an oversized one is ignored', async () => {
      const { chat } = await linked('tg-callback');
      const forged = callback(chat, 'mute:app_1:AAAAAAAAAAAAAAAAAAAAAA');
      expect((await post(forged)).json).toEqual({ outcome: 'PROCESSED' });
      expect(student().log().answers).toEqual([{ callbackQueryId: forged.callback_query.id, text: null }]);
      expect((await post(callback(chat, 'x'.repeat(65)))).json).toEqual({ outcome: 'IGNORED' });
    });
  });

  describe('U-2 erasure leaves no Telegram residue', () => {
    it('DELETE /account removes the link, the thread, the messages and the upload links; the chat can be linked to a new account', async () => {
      const { s, chat } = await linked('tg-erase');
      await post(text(chat, 'my question with fin 5ARXXK7'));
      await post(message(chat, { photo: [{ file_id: 'x' }] }));
      const rows = (table: string, column = 'applicant_id'): string =>
        adminSql(`SELECT count(*) FROM ${table} WHERE ${column} = '${s.applicantId}'`);
      expect(rows('msg.conversation_thread')).toBe('1');
      expect(rows('msg.conversation_message')).toBe('2'); // the student's text and the counselor's static fallback (M-B1)
      expect(rows('msg.vault_upload_deeplink')).toBe('1');
      const del = await call(h, 'DELETE', '/api/v1/account', {
        token: s.accessToken,
        body: { confirm: true },
      });
      expect(del.status).toBe(204);
      for (const table of [
        'msg.conversation_thread',
        'msg.conversation_message',
        'msg.vault_upload_deeplink',
      ])
        expect(rows(table), table).toBe('0');
      expect(rows('identity.applicant', 'id')).toBe('0');
      expect(adminSql(`SELECT count(*) FROM identity.applicant WHERE telegram_chat_id = ${chat}`)).toBe('0');
      // CONTROL: the chat is free again
      const next = await completedAccount(h, 'tg-erase-next');
      student().reset();
      await post(text(chat, `/start ${await linkToken(next)}`));
      expect(
        adminSql(`SELECT telegram_chat_id FROM identity.applicant WHERE id = '${next.applicantId}'`),
      ).toBe(String(chat));
    });
  });

  describe('the separate ops alert bot: enum-rendered tickets only, zero student text', () => {
    const raise = (
      id: string,
      priority: string,
      category: string,
      key: string,
      summary: Record<string, unknown>,
    ): void => {
      adminSql(
        `SELECT ops.raise_ticket('${id}', '${priority}', '${category}', '${key}', NULL, NULL, NULL, NULL, '${JSON.stringify(summary)}'::jsonb, false)`,
      );
    };
    beforeEach(() => {
      adminSql(`UPDATE ops.discrepancy_ticket SET tg_alert_sent_at = now() WHERE tg_alert_sent_at IS NULL`);
      // the page-rate buckets are global (five pages per ten minutes): pages other files sent a few minutes earlier (a fast run no longer spaces files by hours) would hold these back
      adminSql(`DELETE FROM ops.alert_throttle_bucket`);
    });

    it('a new P1 pages the ops chat once with {priority, category, short id, count} and no summary text; a repeat rolls the count and does not page again; a P2 is not paged', async () => {
      const id = randomUUID();
      const key = `IT_TG_ALERT:${id}`;
      raise(id, 'P1', 'EMAIL_HARD_BOUNCE', key, {
        groupKey: 'ALICE-SECRET-free-text',
        note: 'my passport is AA1234567',
      });
      raise(randomUUID(), 'P2', 'SWEEP_JOB_FAILED', `IT_TG_ALERT:p2:${id}`, { note: 'P2-FREE-TEXT' });
      expect(await h.runtime.opsAlerts.run()).toEqual({ sent: 1, failed: 0 });
      expect(ops().log().messages).toEqual([
        expect.objectContaining({ text: `[P1] EMAIL_HARD_BOUNCE | ticket ${id.slice(0, 8)} | count 1` }),
      ]);
      const all = JSON.stringify(ops().log());
      for (const forbidden of ['ALICE', 'AA1234567', 'P2-FREE-TEXT', 'groupKey'])
        expect(all).not.toContain(forbidden);
      // the student bot said nothing; the alert went through the other instance
      expect(student().log().messages).toHaveLength(0);
      // a repeat of the same problem rolls the counter and is not paged twice
      raise(randomUUID(), 'P1', 'EMAIL_HARD_BOUNCE', key, {});
      expect(adminSql(`SELECT tg_digest_roll_count FROM ops.discrepancy_ticket WHERE id = '${id}'`)).toBe(
        '2',
      );
      expect(await h.runtime.opsAlerts.run()).toEqual({ sent: 0, failed: 0 });
    });

    it('an outage leaves the ticket unalerted and the next sweep pages it (no page is lost)', async () => {
      const id = randomUUID();
      raise(id, 'P0', 'RECEIPT_UNDELIVERED', `IT_TG_ALERT:${id}`, {});
      ops().failNextSends(1);
      expect(await h.runtime.opsAlerts.run()).toEqual({ sent: 0, failed: 1 });
      expect(adminSql(`SELECT tg_alert_sent_at IS NULL FROM ops.discrepancy_ticket WHERE id = '${id}'`)).toBe(
        't',
      );
      expect(await h.runtime.opsAlerts.run()).toEqual({ sent: 1, failed: 0 });
      expect(
        ops()
          .log()
          .messages.map((m) => m.text),
      ).toEqual([`[P0] RECEIPT_UNDELIVERED | ticket ${id.slice(0, 8)} | count 1`]);
    });

    it('the sweep runs the alert job and the purge job (isolated, reported)', async () => {
      const id = randomUUID();
      raise(id, 'P1', 'EMAIL_ROW_FAILED', `IT_TG_ALERT:${id}`, {});
      const report = await h.runtime.sweep();
      // the sweep also runs every other job (timers, dead-run sweeps): tickets they raise are paged too, so the assertion is on THIS ticket
      expect((report['opsAlerts'] as { sent: number; failed: number }).failed).toBe(0);
      expect(
        ops()
          .log()
          .messages.filter((m) => m.text.includes(`ticket ${id.slice(0, 8)}`)),
      ).toHaveLength(1);
      expect(
        adminSql(`SELECT tg_alert_sent_at IS NOT NULL FROM ops.discrepancy_ticket WHERE id = '${id}'`),
      ).toBe('t');
      expect(report['opsAlertsError']).toBeUndefined();
    });
  });

  describe('LOCAL ONLY dev route GET /api/v1/dev/telegram/sent', () => {
    it('lists what the fakes were asked to do; bot=ops reads the ops bot; it exists only when the dev routes are composed', async () => {
      const dev = buildApp({
        ...h.runtime,
        devRoutes: telegramDevRoutes(h.runtime.adapters.telegramFake, h.runtime.adapters.opsAlertFake),
      });
      await post(text(newChat(), 'hello'));
      const sent = (await (await dev.app.request('/api/v1/dev/telegram/sent')).json()) as {
        messages: unknown[];
      };
      expect(sent.messages).toHaveLength(1);
      const opsSent = (await (await dev.app.request('/api/v1/dev/telegram/sent?bot=ops')).json()) as {
        messages: unknown[];
      };
      expect(opsSent.messages).toHaveLength(0);
      expect((await dev.app.request('/api/v1/dev/telegram/sent?bot=nope')).status).toBe(400);
      // CONTROL: the production-shaped app (no dev routes) has no such route
      expect((await h.app.request('/api/v1/dev/telegram/sent')).status).toBe(404);
    });
  });
});
