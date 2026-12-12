import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TelegramFake } from '@prometheus/infra-adapters/local';
import { ReminderMute, MUTE_ACTION } from '../src/modules/msg/app/reminder-mute.js';
import { TelegramSpikeWatch, TELEGRAM_SPIKE_THRESHOLD } from '../src/modules/msg/app/telegram-spike.js';
import { signMuteToken, verifyMuteToken, MUTE_TOKEN_TTL_MS } from '../src/modules/msg/domain/mute-token.js';
import { verifyCallbackData } from '../src/modules/msg/domain/callback-data.js';
import { planPromoRestoration } from '../src/modules/commerce/domain/promo-restore.js';
import {
  isAbandoned,
  undecidedPurgeAfter,
  type UndecidedFacts,
} from '../src/modules/apps/domain/retention.js';

const NOW = new Date('2027-03-01T10:00:00Z');
const DAY = 86_400_000;
const APP = '0190a1b2-0000-7000-8000-0000000000aa';
const APPLICANT = '0190a1b2-0000-7000-8000-0000000000a1';

describe('[T6-M-A3b][F-32] reminder-mute token', () => {
  const key = randomBytes(32);
  const token = signMuteToken(key, {
    applicationId: APP,
    expiresAt: new Date(NOW.getTime() + MUTE_TOKEN_TTL_MS),
  });
  it('CONTROL: a token verifies for its application until its expiry', () => {
    expect(verifyMuteToken(key, token, NOW)?.applicationId).toBe(APP);
    expect(verifyMuteToken(key, token, new Date(NOW.getTime() + 29 * DAY))).toBeDefined();
  });
  it('a forged, re-keyed, re-targeted, truncated or expired token is refused', () => {
    expect(verifyMuteToken(randomBytes(32), token, NOW)).toBeUndefined();
    expect(verifyMuteToken(key, `${token}x`, NOW)).toBeUndefined();
    expect(verifyMuteToken(key, token.slice(0, -2), NOW)).toBeUndefined();
    const [body, sig] = token.split('.') as [string, string];
    const other = Buffer.from(
      JSON.stringify({ a: '0190a1b2-0000-7000-8000-0000000000bb', e: 4_102_444_800 }),
    ).toString('base64url');
    expect(verifyMuteToken(key, `${other}.${sig}`, NOW)).toBeUndefined();
    expect(verifyMuteToken(key, `${body}.${sig}.extra`, NOW)).toBeUndefined();
    expect(verifyMuteToken(key, token, new Date(NOW.getTime() + 31 * DAY))).toBeUndefined();
    expect(verifyMuteToken(key, 'x'.repeat(300), NOW)).toBeUndefined();
  });
  it('it is domain-separated: the unsubscribe MAC of the same body is not a mute MAC', async () => {
    const { signUnsubscribeToken } = await import('../src/modules/msg/domain/unsubscribe-token.js');
    const unsub = signUnsubscribeToken(key, { applicantId: APPLICANT, channel: 'EMAIL' });
    const [, sig] = unsub.split('.') as [string, string];
    const [body] = token.split('.') as [string];
    expect(verifyMuteToken(key, `${body}.${sig}`, NOW)).toBeUndefined();
  });
});

describe('[T6-M-A3b][F-32][F-26] ReminderMute: two doors, one use case', () => {
  const build = () => {
    const calls: Array<{ applicationId: string; outcome: string | undefined }> = [];
    const telegram = new TelegramFake();
    const callbackKey = randomBytes(32);
    const linked = { chat: 5150n as bigint | null };
    const mute = new ReminderMute({
      muteKey: randomBytes(32),
      callbackKey,
      now: () => NOW,
      telegram,
      accounts: {
        findChatByApplicant: () => Promise.resolve(linked.chat === null ? null : { chatId: linked.chat }),
      },
      log: () => undefined,
    });
    mute.bind({
      mute: (applicationId, outcome) => {
        calls.push({ applicationId, outcome });
        return Promise.resolve('MUTED');
      },
    });
    return { mute, calls, telegram, callbackKey, linked };
  };

  it('the e-mail door: a valid token mutes (STILL_WAITING and a skipped outcome pass NO decision, a decision passes through); a bad token mutes nothing', async () => {
    const { mute, calls } = build();
    const token = mute.mintToken(APP);
    expect(await mute.muteByToken(token, undefined)).toBe('MUTED');
    expect(await mute.muteByToken(token, 'STILL_WAITING')).toBe('MUTED');
    expect(await mute.muteByToken(token, 'ACCEPTED')).toBe('MUTED');
    expect(calls).toEqual([
      { applicationId: APP, outcome: undefined },
      { applicationId: APP, outcome: undefined },
      { applicationId: APP, outcome: 'ACCEPTED' },
    ]);
    expect(await mute.muteByToken(`${token}x`, 'REJECTED')).toBe('INVALID');
    expect(calls).toHaveLength(3);
  });

  it('the Telegram door: the push carries ONE signed button that verifies for THIS applicant and runs the mute for THIS application; another applicant cannot use it', async () => {
    const { mute, calls, telegram, callbackKey } = build();
    expect(
      await mute.pushPortalCheck({
        applicantId: APPLICANT,
        applicationId: APP,
        locale: 'en',
        universityName: 'Uni',
        portalUrl: 'https://p.example.test',
      }),
    ).toBe(true);
    const sent = telegram.log().messages;
    expect(sent).toHaveLength(1);
    const data = sent[0]?.inlineKeyboard?.[0]?.[0]?.callbackData ?? '';
    const verified = verifyCallbackData(callbackKey, APPLICANT, data, NOW);
    expect(verified?.action).toBe(MUTE_ACTION);
    expect(
      verifyCallbackData(callbackKey, '0190a1b2-0000-7000-8000-0000000000b2', data, NOW),
    ).toBeUndefined();
    expect(
      verifyCallbackData(callbackKey, APPLICANT, data, new Date(NOW.getTime() + 31 * DAY)),
    ).toBeUndefined();
    await mute.callbackAction()({ applicantId: APPLICANT, chatId: 5150n, payload: verified?.payload ?? '' });
    expect(calls).toEqual([{ applicationId: APP, outcome: undefined }]);
    // CONTROL: a payload that is not an application id runs nothing
    await mute.callbackAction()({ applicantId: APPLICANT, chatId: 5150n, payload: 'AAAA' });
    expect(calls).toHaveLength(1);
  });

  it('no linked chat: nothing is pushed (the e-mail reminder is the channel)', async () => {
    const { mute, telegram, linked } = build();
    linked.chat = null;
    expect(
      await mute.pushPortalCheck({
        applicantId: APPLICANT,
        applicationId: APP,
        locale: 'en',
        universityName: 'U',
        portalUrl: '',
      }),
    ).toBe(false);
    expect(telegram.log().messages).toHaveLength(0);
  });

  it('bind is once-only and an unbound mute fails loudly (never silently ignores a tap)', async () => {
    const { mute } = build();
    expect(() => mute.bind({ mute: () => Promise.resolve('MUTED') })).toThrow(/already bound/);
    const unbound = new ReminderMute({
      muteKey: randomBytes(32),
      callbackKey: randomBytes(32),
      now: () => NOW,
      telegram: new TelegramFake(),
      accounts: { findChatByApplicant: () => Promise.resolve(null) },
      log: () => undefined,
    });
    await expect(unbound.muteByToken(unbound.mintToken(APP), undefined)).rejects.toThrow(/not bound/);
  });
});

describe('[T6-M-A3b][ruling 2] TelegramSpikeWatch', () => {
  const run = async (counts: { last10m: number; last60m: number }) => {
    const events: string[] = [];
    const watch = new TelegramSpikeWatch(
      { badRequestCounts: () => Promise.resolve(counts) },
      {
        raise: (s) => (events.push(`raise:${s.count10m}/${s.threshold}`), Promise.resolve()),
        resolve: () => (events.push('resolve'), Promise.resolve()),
      },
    );
    return { report: await watch.run(), events };
  };
  it('raises at the threshold (5) with the summary, not below it (control: 4); resolves only when the whole hour is clean', async () => {
    expect(TELEGRAM_SPIKE_THRESHOLD).toBe(5);
    expect((await run({ last10m: 5, last60m: 5 })).events).toEqual(['raise:5/5']);
    expect((await run({ last10m: 4, last60m: 4 })).events).toEqual([]);
    expect((await run({ last10m: 0, last60m: 3 })).events).toEqual([]); // flapping count: the ticket is not churned
    expect((await run({ last10m: 0, last60m: 0 })).events).toEqual(['resolve']);
  });
});

describe('[T6-M-A3b][1.R6] planPromoRestoration', () => {
  const origin = (rootId: string, consumed: bigint, restored: bigint, expiresDays: number) => ({
    rootId,
    consumedCents: consumed,
    restoredCents: restored,
    expiresAt: new Date(NOW.getTime() + expiresDays * DAY),
  });
  it('restores exactly Pb, earliest-expiring origin first, never more than an origin still has', () => {
    expect(planPromoRestoration(4750n, [origin('b', 3000n, 0n, 200), origin('a', 2000n, 500n, 100)])).toEqual(
      [
        { originRootId: 'a', amountCents: 1500n },
        { originRootId: 'b', amountCents: 3000n },
      ],
    );
    expect(planPromoRestoration(1000n, [origin('a', 2000n, 0n, 1)])).toEqual([
      { originRootId: 'a', amountCents: 1000n },
    ]);
  });
  it('CONTROL: nothing consumed, nothing already available, or Pb = 0 restores nothing', () => {
    expect(planPromoRestoration(500n, [])).toEqual([]);
    expect(planPromoRestoration(500n, [origin('a', 300n, 300n, 1)])).toEqual([]);
    expect(planPromoRestoration(0n, [origin('a', 300n, 0n, 1)])).toEqual([]);
  });
});

describe('[T6-M-A3b][F-17] undecidedPurgeAfter / isAbandoned', () => {
  const fact = (status: string, over: Partial<UndecidedFacts> = {}): UndecidedFacts => ({
    status,
    closedAt: null,
    officialDeadlineAt: null,
    ...over,
  });
  const created = new Date(NOW.getTime() - 400 * DAY);
  it('closed without decision: last closed_at + 90 d, in whole seconds', () => {
    const a = fact('SWAPPED_CLOSED', { closedAt: new Date('2027-01-01T00:00:00.437Z') });
    const b = fact('CANCELLED_INELIGIBLE', { closedAt: new Date('2027-01-10T00:00:00.999Z') });
    expect(undecidedPurgeAfter([a, b], created, NOW)?.toISOString()).toBe('2027-04-10T00:00:00.000Z');
    // CONTROL: a closed application with no closed_at (legacy) gives no clock instead of a guess
    expect(undecidedPurgeAfter([a, fact('EXPIRED_MISSED_DEADLINE')], created, NOW)).toBeNull();
  });
  it('abandoned: GREATEST(window + 270 d, created + 365 d); an application inside its window is not abandoned', () => {
    const window = new Date(NOW.getTime() - 300 * DAY);
    const app = fact('COLLECTING_DOCS', { officialDeadlineAt: window });
    expect(isAbandoned(app, NOW)).toBe(true);
    const want = Math.max(window.getTime() + 270 * DAY, created.getTime() + 365 * DAY);
    expect(undecidedPurgeAfter([app], created, NOW)?.getTime()).toBe(Math.floor(want / 1000) * 1000);
    const young = new Date(NOW.getTime() - 10 * DAY); // document created + 365 d is later than window + 270 d
    expect(undecidedPurgeAfter([app], young, NOW)?.getTime()).toBe(
      Math.floor((young.getTime() + 365 * DAY) / 1000) * 1000,
    );
    expect(
      isAbandoned(fact('COLLECTING_DOCS', { officialDeadlineAt: new Date(NOW.getTime() - 100 * DAY) }), NOW),
    ).toBe(false);
    expect(
      undecidedPurgeAfter(
        [fact('COLLECTING_DOCS', { officialDeadlineAt: new Date(NOW.getTime() - 100 * DAY) })],
        created,
        NOW,
      ),
    ).toBeNull();
  });
  it('a decided or handed-over applicant, and a mix with a live application, get no clock from this rule', () => {
    const closed = fact('SWAPPED_CLOSED', { closedAt: new Date(NOW.getTime() - 5 * DAY) });
    expect(undecidedPurgeAfter([closed, fact('DECISION_RECEIVED')], created, NOW)).toBeNull();
    expect(undecidedPurgeAfter([closed, fact('HANDED_OVER')], created, NOW)).toBeNull();
    expect(
      undecidedPurgeAfter(
        [closed, fact('COLLECTING_DOCS', { officialDeadlineAt: new Date(NOW.getTime() + 30 * DAY) })],
        created,
        NOW,
      ),
    ).toBeNull();
    expect(undecidedPurgeAfter([], created, NOW)).toBeNull();
  });
});
