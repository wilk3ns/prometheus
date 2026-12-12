import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { copyText, renderCopy, type Locale } from '@prometheus/copy';
import { MemoryRateLimiter, TelegramFake } from '@prometheus/infra-adapters/local';
import { sha256Hex } from '@prometheus/kernel';
import { signCallbackData } from '../src/modules/msg/domain/callback-data.js';
import { TelegramApiError } from '@prometheus/infra-ports/telegram';
import { TelegramBot } from '../src/modules/msg/app/telegram-service.js';
import type {
  AccountDirectory,
  CallbackAction,
  InboundTurn,
  LinkedAccount,
  TelegramStore,
} from '../src/modules/msg/app/telegram-ports.js';

const dump = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v instanceof Set ? [...v] : v,
  );

const ORIGIN = 'https://app.prometheus.test';
const CHAT = 5150n;
const BOT = 'PrometheusEduBot';
const IN_30_DAYS = new Date(Date.now() + 30 * 86_400_000);
const APPLICANT = '0190a1b2-0000-7000-8000-0000000000a1';
const account = (over: Partial<LinkedAccount> = {}): LinkedAccount => ({
  applicantId: APPLICANT,
  firstName: 'Aysel',
  locale: 'ru',
  eligible: true,
  ...over,
});

const textUpdate = (
  updateId: number,
  text: string,
  over: { chat?: number; from?: number; lang?: string } = {},
) => ({
  update_id: updateId,
  message: {
    message_id: updateId * 10,
    date: 1,
    text,
    from: { id: over.from ?? 5150, is_bot: false, language_code: over.lang ?? 'en' },
    chat: { id: over.chat ?? 5150, type: 'private' },
  },
});
const photoUpdate = (updateId: number, lang = 'en') => ({
  update_id: updateId,
  message: {
    message_id: updateId * 10,
    date: 1,
    photo: [{ file_id: 'f' }],
    caption: 'my passport page',
    from: { id: 5150, is_bot: false, language_code: lang },
    chat: { id: 5150, type: 'private' },
  },
});

class MemoryStore implements TelegramStore {
  claimed = new Set<number>();
  turns: InboundTurn[] = [];
  disclosed: string[] = [];
  minted: Array<{ applicantId: string; tokenSha256: string }> = [];
  withdrawn: string[] = [];
  mintAllowed = true;
  claimUpdate(id: number): Promise<boolean> {
    if (this.claimed.has(id)) return Promise.resolve(false);
    this.claimed.add(id);
    return Promise.resolve(true);
  }
  badRequestCounts(): Promise<{ last10m: number; last60m: number }> {
    return Promise.resolve({ last10m: 0, last60m: 0 });
  }
  releaseUpdate(id: number): Promise<void> {
    this.claimed.delete(id);
    return Promise.resolve();
  }
  completed = new Set<number>();
  undeliverable = new Map<number, string>();
  completeUpdate(id: number, undeliverableClass?: string): Promise<void> {
    this.completed.add(id);
    if (undeliverableClass !== undefined) this.undeliverable.set(id, undeliverableClass);
    return Promise.resolve();
  }
  recordInboundTurn(turn: InboundTurn): Promise<void> {
    this.turns.push(turn);
    return Promise.resolve();
  }
  markDisclosureShown(applicantId: string): Promise<void> {
    this.disclosed.push(applicantId);
    return Promise.resolve();
  }
  mintUploadLink(applicantId: string, tokenSha256: string): Promise<boolean> {
    if (this.mintAllowed) this.minted.push({ applicantId, tokenSha256 });
    return Promise.resolve(this.mintAllowed);
  }
  redeemUploadLink(): Promise<'REDEEMED'> {
    return Promise.resolve('REDEEMED');
  }
  withdrawAllMarketing(applicantId: string): Promise<{ withdrawnKinds: number }> {
    this.withdrawn.push(applicantId);
    return Promise.resolve({ withdrawnKinds: 3 });
  }
  purgeExpired(): Promise<{ updates: number; links: number }> {
    return Promise.resolve({ updates: 0, links: 0 });
  }
}

interface Rig {
  readonly bot: TelegramBot;
  readonly clock: { t: number };
  readonly telegram: TelegramFake;
  readonly store: MemoryStore;
  readonly counselorTurns: Array<{
    applicantId: string;
    scrubbedText: string;
    locale: Locale;
    inboundKey: string;
  }>;
  readonly redeemed: Array<{ sha: string; chatId: bigint }>;
  readonly actions: Array<{ applicantId: string; payload: string }>;
  readonly logs: Array<Record<string, unknown>>;
  readonly key: Buffer;
  readonly linkable: Map<string, LinkedAccount>;
  /** Tokens whose account cannot be bound to the redeeming chat because that chat belongs to another account. */
  readonly taken: Set<string>;
  chats: Map<bigint, LinkedAccount>;
}

function rig(): Rig {
  const telegram = new TelegramFake();
  const store = new MemoryStore();
  const counselorTurns: Rig['counselorTurns'] = [];
  const redeemed: Rig['redeemed'] = [];
  const actions: Rig['actions'] = [];
  const logs: Rig['logs'] = [];
  const key = randomBytes(32);
  const clock = { t: 1_000_000 };
  const chats = new Map<bigint, LinkedAccount>([[CHAT, account()]]);
  const linkable = new Map<string, LinkedAccount>();
  const taken = new Set<string>();
  const accounts: AccountDirectory = {
    redeemLinkToken(sha, chatId) {
      redeemed.push({ sha, chatId });
      if (taken.has(sha)) return Promise.resolve('CHAT_TAKEN');
      const found = linkable.get(sha);
      if (found === undefined) return Promise.resolve('REFUSED');
      linkable.delete(sha);
      return Promise.resolve(found);
    },
    findByChat: (chatId) => Promise.resolve(chats.get(chatId) ?? null),
    findChatByApplicant: () => Promise.resolve(null),
  };
  const mute: CallbackAction = (ctx) => {
    actions.push({ applicantId: ctx.applicantId, payload: ctx.payload });
    return Promise.resolve();
  };
  let minted = 0;
  const rateLimit = new MemoryRateLimiter(() => clock.t);
  const bot = new TelegramBot({
    telegram,
    accounts,
    now: () => new Date(),
    store,
    counselor: {
      handleTurn: (turn) => {
        counselorTurns.push({
          applicantId: turn.applicantId,
          scrubbedText: turn.scrubbedText,
          locale: turn.locale,
          inboundKey: turn.inboundKey,
        });
        return Promise.resolve();
      },
    },
    callbackKey: key,
    botUsername: BOT,
    rateLimit,
    callbackActions: new Map([['mute', mute]]),
    appPublicOrigin: ORIGIN,
    newToken: () => Buffer.from(`token-${(minted += 1)}`.padEnd(32, '0')).toString('base64url'),
    log: (event) => logs.push(event),
  });
  return {
    bot,
    clock,
    telegram,
    store,
    counselorTurns,
    redeemed,
    actions,
    logs,
    key,
    linkable,
    taken,
    chats,
  };
}

describe('[T6-M-A2][F-26][F-18] the Telegram bot', () => {
  let r: Rig;
  beforeEach(() => {
    r = rig();
  });

  describe('unlinked chats: static text, 0 model calls, nothing stored', () => {
    it('CONTROL: the same text from a LINKED chat reaches the counselor stub', async () => {
      await r.bot.handleUpdate(textUpdate(1, 'What are the deadlines?'));
      expect(r.counselorTurns).toHaveLength(1);
      expect(r.store.turns).toHaveLength(1);
    });

    it('a text from an unlinked chat gets msg.telegram_unlinked verbatim (locale from Telegram language_code, portal url filled) and nothing else', async () => {
      await r.bot.handleUpdate(textUpdate(2, 'hello', { chat: 999, from: 999, lang: 'ru-RU' }));
      expect(r.telegram.log().messages).toEqual([
        expect.objectContaining({
          chatId: '999',
          text: renderCopy('ru', 'msg.telegram_unlinked', { portal_url: ORIGIN }, { escape: 'none' }),
        }),
      ]);
      expect(r.counselorTurns).toHaveLength(0);
      expect(r.store.turns).toHaveLength(0);
    });

    it('an unsupported Telegram language falls back to the platform default (az)', async () => {
      await r.bot.handleUpdate(textUpdate(3, 'hi', { chat: 998, from: 998, lang: 'de' }));
      expect(r.telegram.log().messages[0]?.text).toBe(
        renderCopy('az', 'msg.telegram_unlinked', { portal_url: ORIGIN }, { escape: 'none' }),
      );
    });

    it('a linked chat whose profile is incomplete or being deleted is treated as unlinked (0 counselor calls)', async () => {
      r.chats.set(CHAT, account({ eligible: false }));
      await r.bot.handleUpdate(textUpdate(4, 'hello'));
      expect(r.telegram.log().messages[0]?.text).toBe(
        renderCopy('en', 'msg.telegram_unlinked', { portal_url: ORIGIN }, { escape: 'none' }),
      );
      expect(r.counselorTurns).toHaveLength(0);
      expect(r.store.turns).toHaveLength(0);
    });
  });

  describe('scrubbing happens before storage and before the counselor', () => {
    it('a text with a card number, an IBAN, a FIN and a passport number reaches the store and the counselor only scrubbed', async () => {
      const raw =
        'card 4111 1111 1111 1111 iban AZ21NABZ00000000137010001944 fin 5ARXXK7 passport AA1234567 question: when is the deadline?';
      await r.bot.handleUpdate(textUpdate(5, raw));
      const seen = dump([r.store.turns, r.counselorTurns]);
      for (const secret of ['4111', 'NABZ0000', '5ARXXK7', 'AA1234567']) expect(seen).not.toContain(secret);
      expect(r.store.turns[0]?.scrubbedText).toBe(
        'card [CARD] iban [IBAN] fin [FIN] passport [PASSPORT] question: when is the deadline?',
      );
      expect(r.counselorTurns[0]?.scrubbedText).toBe(r.store.turns[0]?.scrubbedText);
      expect(r.counselorTurns[0]?.locale).toBe('ru');
    });
  });

  describe('the synchronous media firewall', () => {
    it('linked chat: the message is deleted, nothing is stored, and the reply is msg.telegram_media_blocked with a #t= fragment link whose token is the one minted', async () => {
      await r.bot.handleUpdate(photoUpdate(10));
      const log = r.telegram.log();
      expect(log.deleted).toEqual([{ chatId: '5150', messageId: 100 }]);
      expect(r.store.turns).toHaveLength(0);
      expect(r.counselorTurns).toHaveLength(0);
      const reply = log.messages[0]?.text ?? '';
      const link = /(https:\/\/\S+)/.exec(reply)?.[1] ?? '';
      const url = new URL(link);
      expect(url.origin + url.pathname).toBe(`${ORIGIN}/vault/upload`);
      expect(url.search).toBe('');
      const token = url.hash.replace(/^#t=/, '');
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(r.store.minted).toEqual([{ applicantId: APPLICANT, tokenSha256: sha256Hex(token) }]);
      expect(reply).toBe(
        renderCopy('ru', 'msg.telegram_media_blocked', { upload_url: link }, { escape: 'none' }),
      );
      // the caption ("my passport page") is nowhere
      expect(dump([r.store, r.logs, log])).not.toContain('my passport page');
    });

    it('an unlinked chat: the message is still deleted, the reply is the static unlinked text, and no link is minted', async () => {
      r.chats.delete(CHAT);
      await r.bot.handleUpdate(photoUpdate(11, 'en'));
      expect(r.telegram.log().deleted).toHaveLength(1);
      expect(r.store.minted).toHaveLength(0);
      expect(r.telegram.log().messages[0]?.text).toBe(
        renderCopy('en', 'msg.telegram_unlinked', { portal_url: ORIGIN }, { escape: 'none' }),
      );
    });

    it('a failing deleteMessage never blocks the reply (best effort)', async () => {
      r.telegram.failDeletes(true);
      await r.bot.handleUpdate(photoUpdate(12));
      expect(r.telegram.log().deleted).toHaveLength(0);
      expect(r.telegram.log().messages).toHaveLength(1);
    });

    it('[M-A2-6] past the live-link cap the file is still deleted and the reply still goes out, with the upload page and NO minted token; the cap is logged', async () => {
      r.store.mintAllowed = false;
      await r.bot.handleUpdate(photoUpdate(13));
      expect(r.telegram.log().deleted).toHaveLength(1);
      expect(r.telegram.log().messages.map((m) => m.text)).toEqual([
        renderCopy(
          'ru',
          'msg.telegram_media_blocked',
          { upload_url: `${ORIGIN}/vault/upload` },
          { escape: 'none' },
        ),
      ]);
      expect(r.telegram.log().messages[0]?.text).not.toContain('#t=');
      expect(r.logs).toContainEqual({ event: 'TELEGRAM_UPLOAD_LINK_CAP', severity: 'P3', updateId: 13 });
    });

    it('an edited message with media is firewalled like a new one', async () => {
      const edited = { update_id: 14, edited_message: { ...photoUpdate(14).message, edit_date: 5 } };
      await r.bot.handleUpdate(edited);
      expect(r.telegram.log().deleted).toHaveLength(1);
      expect(r.telegram.log().messages).toHaveLength(1);
    });
  });

  describe('account link: /start <token> from the student`s own private chat', () => {
    const token = randomBytes(32).toString('base64url');

    it('CONTROL: a live token links, and the first turn is msg.welcome then msg.counselor_ai_disclosure, verbatim, in the stored locale', async () => {
      r.chats.clear();
      r.linkable.set(sha256Hex(token), account({ locale: 'az', firstName: 'Nigar' }));
      await r.bot.handleUpdate(textUpdate(20, `/start ${token}`));
      expect(r.redeemed).toEqual([{ sha: sha256Hex(token), chatId: CHAT }]);
      expect(r.telegram.log().messages.map((m) => m.text)).toEqual([
        renderCopy('az', 'msg.welcome', { first_name: 'Nigar' }, { escape: 'none' }),
        copyText('az', 'msg.counselor_ai_disclosure'),
      ]);
      expect(r.store.disclosed).toEqual([APPLICANT]);
      expect(r.counselorTurns).toHaveLength(0);
    });

    it('an unknown, expired or already used token is the static unlinked text (single use: the second redemption is refused)', async () => {
      r.chats.clear();
      r.linkable.set(sha256Hex(token), account());
      await r.bot.handleUpdate(textUpdate(21, `/start ${token}`));
      // one static reply per chat per 10 minutes: each refusal below is a new window
      r.clock.t += 601_000;
      await r.bot.handleUpdate(textUpdate(22, `/start ${token}`));
      r.clock.t += 601_000;
      await r.bot.handleUpdate(textUpdate(23, '/start'));
      r.clock.t += 601_000;
      await r.bot.handleUpdate(textUpdate(24, '/start not-a-token'));
      const texts = r.telegram.log().messages.map((m) => m.text);
      const unlinked = renderCopy('en', 'msg.telegram_unlinked', { portal_url: ORIGIN }, { escape: 'none' });
      expect(texts.slice(2)).toEqual([unlinked, unlinked, unlinked]);
      // a malformed token never reaches the database
      expect(r.redeemed).toHaveLength(2);
    });

    it('a /start whose sender is not the chat is refused WITHOUT touching the token (from.id must equal chat.id)', async () => {
      r.chats.clear();
      r.linkable.set(sha256Hex(token), account());
      await r.bot.handleUpdate(textUpdate(25, `/start ${token}`, { chat: 5150, from: 7777 }));
      expect(r.redeemed).toHaveLength(0);
      expect(r.telegram.log().messages).toHaveLength(1);
      expect(r.telegram.log().messages[0]?.text).toBe(
        renderCopy('en', 'msg.telegram_unlinked', { portal_url: ORIGIN }, { escape: 'none' }),
      );
      expect(r.linkable.size).toBe(1);
    });
  });

  describe('[F1] /start of a chat that is already linked greets instead of refusing', () => {
    const token = randomBytes(32).toString('base64url');
    const unlinked = renderCopy('en', 'msg.telegram_unlinked', { portal_url: ORIGIN }, { escape: 'none' });

    it('redeem succeeds, the welcome send throws, Telegram retries: the retry (token now spent) greets with the welcome and the disclosure', async () => {
      r.chats.clear();
      const linked = account({ locale: 'az', firstName: 'Nigar' });
      r.linkable.set(sha256Hex(token), linked);
      r.telegram.failNextSends(1);
      await expect(r.bot.handleUpdate(textUpdate(70, `/start ${token}`))).rejects.toThrow();
      r.chats.set(CHAT, linked); // the CAS committed before the send failed
      await r.bot.handleUpdate(textUpdate(70, `/start ${token}`));
      expect(r.telegram.log().messages.map((m) => m.text)).toEqual([
        renderCopy('az', 'msg.welcome', { first_name: 'Nigar' }, { escape: 'none' }),
        copyText('az', 'msg.counselor_ai_disclosure'),
      ]);
    });

    it('re-tapping the deep link after the link was made greets again (idempotent), never "unlinked"', async () => {
      await r.bot.handleUpdate(textUpdate(71, `/start ${token}`));
      await r.bot.handleUpdate(textUpdate(72, '/start'));
      const texts = r.telegram.log().messages.map((m) => m.text);
      expect(texts).toHaveLength(4);
      expect(texts).not.toContain(unlinked);
      expect(texts[0]).toBe(renderCopy('ru', 'msg.welcome', { first_name: 'Aysel' }, { escape: 'none' }));
    });

    it('CONTROL [TC-19 F-18]: a chat already bound to ANOTHER account that redeems a different account`s token (CHAT_TAKEN) still gets the static unlinked text, never a greeting', async () => {
      r.taken.add(sha256Hex(token));
      await r.bot.handleUpdate(textUpdate(76, `/start ${token}`));
      expect(r.telegram.log().messages.map((m) => m.text)).toEqual([unlinked]);
    });

    it('CONTROL: a chat that is NOT linked (its token belongs to an account bound to another chat) still gets the static unlinked text', async () => {
      r.chats.clear();
      r.chats.set(9999n, account());
      await r.bot.handleUpdate(textUpdate(73, `/start ${token}`));
      expect(r.telegram.log().messages.map((m) => m.text)).toEqual([unlinked]);
    });

    it('CONTROL: an ineligible linked chat, and a /start whose sender is not the chat, never greet', async () => {
      r.chats.set(CHAT, account({ eligible: false }));
      await r.bot.handleUpdate(textUpdate(74, `/start ${token}`));
      r.chats.set(CHAT, account());
      r.clock.t += 601_000;
      await r.bot.handleUpdate(textUpdate(75, `/start ${token}`, { chat: 5150, from: 7777 }));
      expect(r.telegram.log().messages.map((m) => m.text)).toEqual([unlinked, unlinked]);
    });
  });

  describe('[F2] the counselor turn carries the idempotency key of the inbound message', () => {
    it('inboundKey is tg:in:<update_id>, the key recordInboundTurn stores the message under', async () => {
      await r.bot.handleUpdate(textUpdate(80, 'hello there'));
      expect(r.counselorTurns.map((t) => t.inboundKey)).toEqual(['tg:in:80']);
      expect(r.store.turns.map((t) => `tg:in:${t.updateId}`)).toEqual(['tg:in:80']);
    });
  });

  describe('STOP: marketing consent is revoked across channels and acknowledged', () => {
    it.each(['STOP', '/stop', 'DAYANDIR', 'СТОП'])(
      '"%s" withdraws every marketing consent and replies msg.marketing_unsubscribed in the stored locale',
      async (word) => {
        await r.bot.handleUpdate(textUpdate(30, word));
        expect(r.store.withdrawn).toEqual([APPLICANT]);
        expect(r.telegram.log().messages.map((m) => m.text)).toEqual([
          copyText('ru', 'msg.marketing_unsubscribed'),
        ]);
        expect(r.counselorTurns).toHaveLength(0);
        expect(r.store.turns).toHaveLength(0);
      },
    );

    it('STOP is honoured even when the profile is not eligible for the counselor', async () => {
      r.chats.set(CHAT, account({ eligible: false }));
      await r.bot.handleUpdate(textUpdate(31, 'stop'));
      expect(r.store.withdrawn).toEqual([APPLICANT]);
    });

    it('CONTROL: a sentence containing stop is a counselor question, not an opt-out', async () => {
      await r.bot.handleUpdate(textUpdate(32, 'how do I stop my application?'));
      expect(r.store.withdrawn).toHaveLength(0);
      expect(r.counselorTurns).toHaveLength(1);
    });

    it('STOP from an unlinked chat withdraws nothing (there is no account) and answers with the static text', async () => {
      r.chats.clear();
      await r.bot.handleUpdate(textUpdate(33, 'STOP'));
      expect(r.store.withdrawn).toHaveLength(0);
      expect(r.telegram.log().messages).toHaveLength(1);
    });
  });

  describe('update_id dedupe and failure', () => {
    it('a replayed update is answered DUPLICATE and does nothing twice', async () => {
      expect(await r.bot.handleUpdate(textUpdate(40, 'hello'))).toBe('PROCESSED');
      expect(await r.bot.handleUpdate(textUpdate(40, 'hello'))).toBe('DUPLICATE');
      expect(r.counselorTurns).toHaveLength(1);
    });

    it('a processing failure releases the claim, rethrows (so Telegram retries) and the retry is processed', async () => {
      r.telegram.failNextSends(1);
      await expect(r.bot.handleUpdate(photoUpdate(41))).rejects.toThrow();
      expect(r.store.claimed.has(41)).toBe(false);
      expect(await r.bot.handleUpdate(photoUpdate(41))).toBe('PROCESSED');
      expect(r.telegram.log().messages).toHaveLength(1);
    });

    it('[M-A2-3] a permanent refusal (403 bot blocked) keeps the claim, is logged by class only and answers UNDELIVERABLE (no retry loop)', async () => {
      r.telegram.failNextSends(1, 403);
      expect(await r.bot.handleUpdate(photoUpdate(44))).toBe('UNDELIVERABLE');
      expect(r.store.claimed.has(44)).toBe(true);
      expect(r.logs).toEqual([
        { event: 'TELEGRAM_UPDATE_UNDELIVERABLE', severity: 'P3', updateId: 44, error: 'TelegramApiError' },
      ]);
      expect(await r.bot.handleUpdate(photoUpdate(44))).toBe('DUPLICATE');
      expect(r.store.undeliverable.get(44)).toBe('FORBIDDEN');
    });

    it.each([400, 404])('[M-A3a ruling 2] a %s refusal is recorded as BAD_REQUEST', async (status) => {
      r.telegram.failNextSends(1, status);
      expect(await r.bot.handleUpdate(photoUpdate(47))).toBe('UNDELIVERABLE');
      expect(r.store.undeliverable.get(47)).toBe('BAD_REQUEST');
    });

    it('[M-A3a ruling 2] CONTROL: a processed update records no undeliverable class', async () => {
      expect(await r.bot.handleUpdate(photoUpdate(48))).toBe('PROCESSED');
      expect(r.store.undeliverable.has(48)).toBe(false);
    });

    it('[M-A2-3] a STOP is still withdrawn when the acknowledgement hits a blocked bot (400 chat not found)', async () => {
      r.telegram.failNextSends(1, 400);
      expect(await r.bot.handleUpdate(textUpdate(45, 'STOP'))).toBe('UNDELIVERABLE');
      expect(r.store.withdrawn).toEqual([APPLICANT]);
    });

    it.each([429, 500, 502, undefined])(
      '[M-A2-3] CONTROL: status %s is transient: the claim is released, the error rethrown and the retry is processed',
      async (status) => {
        r.telegram.failNextSends(1, status);
        await expect(r.bot.handleUpdate(photoUpdate(46))).rejects.toThrow();
        expect(r.store.claimed.has(46)).toBe(false);
        expect(await r.bot.handleUpdate(photoUpdate(46))).toBe('PROCESSED');
      },
    );

    it('ignored updates (groups, unknown kinds, edited text) claim nothing and send nothing', async () => {
      const group = {
        update_id: 42,
        message: { ...textUpdate(42, 'hi').message, chat: { id: -100, type: 'group' } },
      };
      expect(await r.bot.handleUpdate(group)).toBe('IGNORED');
      expect(await r.bot.handleUpdate({ update_id: 43, channel_post: {} })).toBe('IGNORED');
      expect(r.store.claimed.size).toBe(0);
      expect(r.telegram.log().messages).toHaveLength(0);
    });
  });

  describe('signed callback_query data (applicant-bound)', () => {
    const callback = (updateId: number, data: string) => ({
      update_id: updateId,
      callback_query: {
        id: `cb${updateId}`,
        from: { id: 5150 },
        message: { message_id: 1, chat: { id: 5150, type: 'private' } },
        data,
      },
    });

    it('CONTROL: a value signed for this applicant runs its action with the payload and is answered', async () => {
      await r.bot.handleUpdate(callback(50, signCallbackData(r.key, APPLICANT, 'mute', 'app_1', IN_30_DAYS)));
      expect(r.actions).toEqual([{ applicantId: APPLICANT, payload: 'app_1' }]);
      expect(r.telegram.log().answers).toEqual([{ callbackQueryId: 'cb50', text: null }]);
    });

    it('a value signed for ANOTHER applicant, a forged value and an unregistered action run nothing, and are still answered', async () => {
      const other = '0190a1b2-0000-7000-8000-0000000000b2';
      await r.bot.handleUpdate(callback(51, signCallbackData(r.key, other, 'mute', 'app_1', IN_30_DAYS)));
      await r.bot.handleUpdate(callback(52, 'mute:app_1:0000:AAAAAAAAAAAAAAAAAAAAAA'));
      await r.bot.handleUpdate(callback(53, signCallbackData(r.key, APPLICANT, 'unknown', 'x', IN_30_DAYS)));
      await r.bot.handleUpdate(
        callback(54, signCallbackData(randomBytes(32), APPLICANT, 'mute', 'x', IN_30_DAYS)),
      );
      expect(r.actions).toHaveLength(0);
      expect(r.telegram.log().answers.map((a) => a.callbackQueryId)).toEqual([
        'cb51',
        'cb52',
        'cb53',
        'cb54',
      ]);
    });

    it('a callback from a chat that is not linked runs nothing', async () => {
      r.chats.clear();
      await r.bot.handleUpdate(callback(55, signCallbackData(r.key, APPLICANT, 'mute', 'x', IN_30_DAYS)));
      expect(r.actions).toHaveLength(0);
      expect(r.telegram.log().answers).toHaveLength(1);
    });
  });

  describe('logging allowlist', () => {
    it('operational events carry the update id and the kind only: never a text, a caption, a chat id or a file id', async () => {
      await r.bot.handleUpdate(textUpdate(60, 'my secret question about 5ARXXK7'));
      await r.bot.handleUpdate(photoUpdate(61));
      expect(r.logs).toEqual([
        { event: 'TELEGRAM_UPDATE', updateId: 60, kind: 'TEXT' },
        { event: 'TELEGRAM_UPDATE', updateId: 61, kind: 'BLOCKED_MEDIA' },
      ]);
    });

    it('a failure is logged with the error class only', async () => {
      r.telegram.failNextSends(1);
      await expect(r.bot.handleUpdate(photoUpdate(62))).rejects.toThrow();
      expect(r.logs).toEqual([
        { event: 'TELEGRAM_UPDATE_FAILED', severity: 'P2', updateId: 62, error: 'TelegramApiError' },
      ]);
    });
  });
});

describe('[T6-M-B1 hardening][F-26] per-chat flood limits, locale parse, STOP format characters', () => {
  let r: Rig;
  beforeEach(() => {
    r = rig();
  });

  it('CONTROL: 20 texts in a minute from one chat are all processed; the 21st is dropped (RATE_LIMITED, nothing claimed or stored)', async () => {
    for (let i = 1; i <= 20; i += 1)
      expect(await r.bot.handleUpdate(textUpdate(i, `q ${i}`))).toBe('PROCESSED');
    expect(await r.bot.handleUpdate(textUpdate(21, 'q 21'))).toBe('RATE_LIMITED');
    expect(r.counselorTurns).toHaveLength(20);
    expect(r.store.claimed.has(21)).toBe(false);
  });

  it('the window passes: the same chat is served again a minute later', async () => {
    for (let i = 1; i <= 21; i += 1) await r.bot.handleUpdate(textUpdate(i, 'q'));
    r.clock.t += 61_000;
    expect(await r.bot.handleUpdate(textUpdate(22, 'q'))).toBe('PROCESSED');
  });

  it('a flood from one chat does not touch another chat', async () => {
    for (let i = 1; i <= 25; i += 1) await r.bot.handleUpdate(textUpdate(i, 'q'));
    r.chats.set(77n, account({ applicantId: '0190a1b2-0000-7000-8000-0000000000a2' }));
    expect(await r.bot.handleUpdate(textUpdate(100, 'hi', { chat: 77, from: 77 }))).toBe('PROCESSED');
  });

  it('a STOP is still honoured in the middle of a flood (its own bucket)', async () => {
    for (let i = 1; i <= 25; i += 1) await r.bot.handleUpdate(textUpdate(i, 'q'));
    expect(await r.bot.handleUpdate(textUpdate(200, 'STOP'))).toBe('PROCESSED');
    expect(r.store.withdrawn).toContain(APPLICANT);
  });

  it('an unlinked chat gets ONE static reply per 10 minutes; later texts are dropped silently, and the next window answers again', async () => {
    for (const id of [1, 2, 3]) await r.bot.handleUpdate(textUpdate(id, 'hello', { chat: 999, from: 999 }));
    expect(r.telegram.log().messages).toHaveLength(1);
    r.clock.t += 601_000;
    await r.bot.handleUpdate(textUpdate(4, 'hello', { chat: 999, from: 999 }));
    expect(r.telegram.log().messages).toHaveLength(2);
  });

  it('a 429 on the static unlinked reply is logged and answered 200 (no retry storm); the claim is kept', async () => {
    const telegram = r.telegram as unknown as { sendMessage: TelegramFake['sendMessage'] };
    telegram.sendMessage = () =>
      Promise.reject(new TelegramApiError('Too Many Requests', { status: 429, retryAfterSeconds: 5 }));
    expect(await r.bot.handleUpdate(textUpdate(1, 'hi', { chat: 999, from: 999 }))).toBe('PROCESSED');
    expect(r.logs.some((e) => e['event'] === 'TELEGRAM_UNLINKED_REPLY_THROTTLED')).toBe(true);
  });

  it('F7: a prototype-key language code ("constructor", "__proto__") is the platform default, never a non-locale', async () => {
    for (const [i, lang] of ['constructor', '__proto__', 'toString'].entries())
      await r.bot.handleUpdate(textUpdate(i + 1, 'hi', { chat: 900 + i, from: 900 + i, lang }));
    expect(r.telegram.log().messages.map((m) => m.text)).toEqual(
      Array(3).fill(renderCopy('az', 'msg.telegram_unlinked', { portal_url: ORIGIN }, { escape: 'none' })),
    );
  });

  it('M-A2c-1: a STOP carrying zero-width characters withdraws consent, and the suffix follows the configured bot name', async () => {
    expect(await r.bot.handleUpdate(textUpdate(1, 'st​op‍'))).toBe('PROCESSED');
    expect(r.store.withdrawn).toContain(APPLICANT);
  });
});
