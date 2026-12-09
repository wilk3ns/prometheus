import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signCallbackData, verifyCallbackData } from '../src/modules/msg/domain/callback-data.js';
import { luhnValid, scrubText } from '../src/modules/msg/domain/pii-scrubber.js';
import { verifySecretToken } from '../src/modules/msg/domain/telegram-secret.js';
import { classifyUpdate, inboundKeyOf, parseTextCommand } from '../src/modules/msg/domain/telegram-update.js';

const BOT = 'PrometheusEduBot';

const PRIVATE_CHAT = { id: 4242, type: 'private' } as const;
const FROM = { id: 4242, is_bot: false, language_code: 'ru' } as const;

const message = (extra: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  update_id: 100,
  message: { message_id: 7, date: 1_700_000_000, from: FROM, chat: PRIVATE_CHAT, ...extra, ...over },
});

/** The 13 kinds of ENG-T6 section 4 plus the extra kinds of TC-19 F-26 ("14 media types blocked" is a fixture set of at least 14). */
const MEDIA: ReadonlyArray<[string, Record<string, unknown>]> = [
  ['photo', { photo: [{ file_id: 'x', file_unique_id: 'y', width: 1, height: 1 }] }],
  ['document', { document: { file_id: 'x', file_unique_id: 'y' } }],
  ['video', { video: { file_id: 'x', file_unique_id: 'y', width: 1, height: 1, duration: 1 } }],
  ['audio', { audio: { file_id: 'x', file_unique_id: 'y', duration: 1 } }],
  ['voice', { voice: { file_id: 'x', file_unique_id: 'y', duration: 1 } }],
  ['video_note', { video_note: { file_id: 'x', file_unique_id: 'y', length: 1, duration: 1 } }],
  ['animation', { animation: { file_id: 'x', file_unique_id: 'y', width: 1, height: 1, duration: 1 } }],
  ['sticker', { sticker: { file_id: 'x', file_unique_id: 'y', type: 'regular' } }],
  ['contact', { contact: { phone_number: '+994500000000', first_name: 'A' } }],
  ['location', { location: { latitude: 40.4, longitude: 49.8 } }],
  ['venue', { venue: { location: { latitude: 40.4, longitude: 49.8 }, title: 'T', address: 'A' } }],
  ['passport_data', { passport_data: { data: [], credentials: {} } }],
  ['paid_media', { paid_media: { star_count: 1, paid_media: [] } }],
  ['poll', { poll: { id: 'p', question: 'q', options: [] } }],
  ['dice', { dice: { emoji: 'x', value: 3 } }],
  ['game', { game: { title: 'g', description: 'd', photo: [] } }],
  ['story', { story: { chat: PRIVATE_CHAT, id: 1 } }],
  [
    'invoice',
    { invoice: { title: 't', description: 'd', start_parameter: 's', currency: 'EUR', total_amount: 1 } },
  ],
  ['successful_payment', { successful_payment: { currency: 'EUR', total_amount: 1 } }],
  ['caption-bearing photo', { photo: [{ file_id: 'x', file_unique_id: 'y' }], caption: 'my passport' }],
  ['a kind Telegram adds next year', { quantum_attachment: { id: 'q' } }],
  ['text that smuggles a document next to it', { text: 'hello', document: { file_id: 'x' } }],
];

describe('[T6-M-A2][F-26][G4] classifyUpdate: an allowlist, not a deny-list of media kinds', () => {
  it('CONTROL: a plain text message (with the allowed decoration keys) is TEXT with its text, ids and language', () => {
    const update = classifyUpdate(
      message({
        text: 'Salam',
        entities: [{ type: 'bold', offset: 0, length: 1 }],
        link_preview_options: { is_disabled: true },
        reply_to_message: { message_id: 1, photo: [{ file_id: 'inner' }] },
      }),
    );
    expect(update).toEqual({
      kind: 'TEXT',
      updateId: 100,
      chatId: 4242n,
      fromId: 4242n,
      messageId: 7,
      text: 'Salam',
      languageCode: 'ru',
    });
  });

  it.each(MEDIA)(
    '[%s] in a private chat is BLOCKED_MEDIA and carries only ids (no content field exists to read)',
    (_name, extra) => {
      const update = classifyUpdate(message(extra));
      expect(update).toEqual({
        kind: 'BLOCKED_MEDIA',
        updateId: 100,
        chatId: 4242n,
        fromId: 4242n,
        messageId: 7,
        languageCode: 'ru',
      });
      expect(Object.keys(update)).not.toContain('text');
    },
  );

  it('the fixture set holds at least 14 distinct non-text kinds (G4 "14 media types blocked")', () => {
    expect(MEDIA.length).toBeGreaterThanOrEqual(14);
  });

  it('an EDITED message is firewalled exactly like a new one: edited media is BLOCKED_MEDIA', () => {
    const edited = {
      update_id: 101,
      edited_message: { ...message({ photo: [{ file_id: 'x' }] }).message, edit_date: 1_700_000_100 },
    };
    expect(classifyUpdate(edited).kind).toBe('BLOCKED_MEDIA');
  });

  it('an edited TEXT is never answered again (IGNORED)', () => {
    const edited = { update_id: 102, edited_message: { ...message({ text: 'hi' }).message, edit_date: 1 } };
    expect(classifyUpdate(edited).kind).toBe('IGNORED');
  });

  it('a group, supergroup or channel message of any kind is IGNORED (never served, never stored)', () => {
    for (const type of ['group', 'supergroup', 'channel'])
      for (const extra of [{ text: 'hi' }, { photo: [{ file_id: 'x' }] }])
        expect(classifyUpdate(message(extra, { chat: { id: -1001, type } })).kind).toBe('IGNORED');
  });

  it('a bot sender, a missing sender and a text above 4096 characters are not served as text', () => {
    expect(classifyUpdate(message({ text: 'hi' }, { from: { ...FROM, is_bot: true } })).kind).toBe('IGNORED');
    expect(classifyUpdate(message({ text: 'hi' }, { from: undefined })).kind).toBe('IGNORED');
    expect(classifyUpdate(message({ text: 'x'.repeat(4097) })).kind).toBe('BLOCKED_MEDIA');
    expect(classifyUpdate(message({ text: 'x'.repeat(4096) })).kind).toBe('TEXT');
  });

  it('update kinds outside the allowlist, and malformed input, are IGNORED', () => {
    for (const raw of [
      { update_id: 1, channel_post: { chat: PRIVATE_CHAT } },
      { update_id: 1, my_chat_member: {} },
      { update_id: 1, inline_query: { id: 'x' } },
      { message: { text: 'no update id' } },
      { update_id: -1, message: {} },
      { update_id: 1.5, message: {} },
      null,
      'text',
      [],
      42,
    ])
      expect(classifyUpdate(raw).kind).toBe('IGNORED');
  });

  it('a callback query needs a private chat, its own sender, and data of at most 64 bytes', () => {
    const query = (over: Record<string, unknown> = {}) => ({
      update_id: 5,
      callback_query: {
        id: 'cb1',
        from: FROM,
        message: { message_id: 9, chat: PRIVATE_CHAT },
        data: 'mute::abc',
        ...over,
      },
    });
    expect(classifyUpdate(query())).toEqual({
      kind: 'CALLBACK',
      updateId: 5,
      callbackQueryId: 'cb1',
      chatId: 4242n,
      fromId: 4242n,
      data: 'mute::abc',
    });
    expect(classifyUpdate(query({ data: 'x'.repeat(65) })).kind).toBe('IGNORED');
    expect(classifyUpdate(query({ data: 'x'.repeat(64) })).kind).toBe('CALLBACK');
    expect(classifyUpdate(query({ data: undefined })).kind).toBe('IGNORED');
    expect(classifyUpdate(query({ message: undefined })).kind).toBe('IGNORED');
    expect(classifyUpdate(query({ message: { message_id: 9, chat: { id: 1, type: 'group' } } })).kind).toBe(
      'IGNORED',
    );
  });
});

describe('[T6-M-A2][F-26][F-18] parseTextCommand', () => {
  const token = randomBytes(32).toString('base64url');

  it('/start with a 256-bit base64url token is START with it; anything else after /start has no token', () => {
    expect(parseTextCommand(`/start ${token}`, BOT)).toEqual({ kind: 'START', token });
    expect(parseTextCommand(`/start@PrometheusEduBot ${token}`, BOT)).toEqual({ kind: 'START', token });
    expect(parseTextCommand('/start', BOT)).toEqual({ kind: 'START', token: undefined });
    expect(parseTextCommand('/start short', BOT)).toEqual({ kind: 'START', token: undefined });
    expect(parseTextCommand(`/start ${token}x`, BOT)).toEqual({ kind: 'START', token: undefined });
  });

  it.each([
    'STOP',
    'stop',
    'Stop',
    '/stop',
    '/stop@PrometheusEduBot',
    'DAYANDIR',
    'dayandır',
    'СТОП',
    'стоп',
    '  STOP  ',
  ])('"%s" is STOP', (word) => {
    expect(parseTextCommand(word, BOT)).toEqual({ kind: 'STOP' });
  });

  // [T6 M-A2 cycle 1, reviewer M-2] NFKC, case fold with the Azerbaijani dotted/dotless i, surrounding whitespace and punctuation trimmed
  it.each([
    'Stop.',
    'STOP!',
    'СТОП!',
    'Стоп!!',
    'DAYANDİR',
    'dayandİr',
    'dayandır',
    'DAYANDIR.',
    ' /STOP ',
    '/stop!',
    '"stop"',
    'ＳＴＯＰ',
    'stop \u{1F6D1}',
    '\n/Stop@PrometheusEduBot.\n',
  ])('[M-2] %j is STOP after normalisation', (word) => {
    expect(parseTextCommand(word, BOT)).toEqual({ kind: 'STOP' });
  });

  it('[M-2] CONTROL: more than one token, or a different word, is still PLAIN after normalisation', () => {
    for (const text of [
      'please stop sending',
      'stopper',
      'stop, please',
      'stop! stop!',
      'stop-kran',
      'dayandirma',
      '...',
      '!',
    ])
      expect(parseTextCommand(text, BOT)).toEqual({ kind: 'PLAIN' });
  });

  // [M-A2c-1] format characters (Cf) are invisible: zero-width space / joiner / BOM / BiDi marks anywhere in the word
  it.each(['stop​', 'st​op', '​stop', 'STOP‍', '﻿/stop', 'dayan­dir', '‮стоп‬', '/sto⁠p'])(
    '[M-A2c-1] %j is STOP with its format characters removed',
    (word) => {
      expect(parseTextCommand(word, BOT)).toEqual({ kind: 'STOP' });
    },
  );

  it('[M-A2c-1] CONTROL: removing format characters does not merge two tokens, and a format character is no token separator', () => {
    expect(parseTextCommand('stop​ stop', BOT)).toEqual({ kind: 'PLAIN' });
    expect(parseTextCommand('please​stop', BOT)).toEqual({ kind: 'PLAIN' });
  });

  it('[M-A2c-1] the bot suffix comes from the configured username: a renamed bot works, the old name does not', () => {
    expect(parseTextCommand('/stop@NewEduBot', 'NewEduBot')).toEqual({ kind: 'STOP' });
    expect(parseTextCommand('/stop@newedubot', 'NewEduBot')).toEqual({ kind: 'STOP' });
    expect(parseTextCommand('/stop@PrometheusEduBot', 'NewEduBot')).toEqual({ kind: 'PLAIN' });
    const token = randomBytes(32).toString('base64url');
    expect(parseTextCommand(`/start@NewEduBot ${token}`, 'NewEduBot')).toEqual({ kind: 'START', token });
  });

  it('inboundKeyOf is the one spelling of the per-update turn key', () => {
    expect(inboundKeyOf(42)).toBe('tg:in:42');
  });

  it('CONTROL: a sentence that contains the word is PLAIN (a question for the counselor, not an opt-out)', () => {
    for (const text of ['please stop sending', 'stop it now', 'how do I stop', 'стоп-кран', 'hello', ''])
      expect(parseTextCommand(text, BOT)).toEqual({ kind: 'PLAIN' });
  });
});

describe('[T6-M-A2][F-26] scrubText: FIN, passport, IBAN and Luhn PAN never survive', () => {
  const clean = (text: string) => scrubText(text);

  it('CONTROL: prose without an identifier is returned byte for byte, with 0 redactions', () => {
    const text = 'Hello! I want to study computer science in Poland in 2027. My GPA is 3.8 and IELTS 7.5.';
    expect(clean(text)).toEqual({ text, redactions: { iban: 0, pan: 0, passport: 0, fin: 0 } });
  });

  it('an Azerbaijani FIN (7 alphanumerics with a digit) is redacted wherever it stands', () => {
    const r = clean('my FIN is 5ARXXK7 and also 1AB2CD3, thanks');
    expect(r.text).toBe('my FIN is [FIN] and also [FIN], thanks');
    expect(r.redactions.fin).toBe(2);
  });

  it('a 9-character passport number is redacted (letters and digits, any case)', () => {
    const r = clean('passport AA1234567 / c12345678 ok');
    expect(r.text).toBe('passport [PASSPORT] / [PASSPORT] ok');
    expect(r.redactions.passport).toBe(2);
  });

  it('an IBAN is redacted whole, with and without spaces, and its pieces are not re-matched as FINs', () => {
    const compact = clean('IBAN AZ21NABZ00000000137010001944 please');
    expect(compact.text).toBe('IBAN [IBAN] please');
    expect(compact.redactions).toEqual({ iban: 1, pan: 0, passport: 0, fin: 0 });
    const spaced = clean('pay to az21 nabz 0000 0000 1370 1000 1944 now');
    expect(spaced.text).toBe('pay to [IBAN] now');
    expect(clean('GB82WEST12345698765432').text).toBe('[IBAN]');
  });

  it('CONTROL: the words after an IBAN stay (the match ends at the registry length of its country); a lookalike of an unknown country stays too', () => {
    expect(clean('IBAN AZ21NABZ00000000137010001944 please send').text).toBe('IBAN [IBAN] please send');
    expect(clean('GB82 WEST 1234 5698 7654 32 is mine').text).toBe('[IBAN] is mine');
    expect(clean('ab12 hello world today again').text).toBe('ab12 hello world today again');
  });

  it('a card number is redacted only when it passes the Luhn check (spaces and hyphens allowed)', () => {
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    for (const pan of ['4111111111111111', '4111 1111 1111 1111', '4111-1111-1111-1111', '5500005555555559'])
      expect(clean(`card ${pan} exp`)).toEqual({
        text: 'card [CARD] exp',
        redactions: { iban: 0, pan: 1, passport: 0, fin: 0 },
      });
    // CONTROL: a 16-digit number that fails Luhn is not a card
    expect(clean('order 4111111111111112 shipped').redactions.pan).toBe(0);
  });

  it('never leaves any digit of a redacted identifier behind, over generated identifiers', () => {
    const alnum = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
    const pick = (n: number): string => Array.from(randomBytes(n), (b) => alnum[b % alnum.length]).join('');
    for (let i = 0; i < 200; i += 1) {
      const fin = `${pick(6)}7`;
      const passport = `${pick(8)}3`;
      const out = clean(`fin ${fin} passport ${passport}`).text;
      expect(out).not.toContain(fin);
      expect(out).not.toContain(passport);
    }
  });

  // [T6 M-A2 cycle 1, reviewer M-4] recall: the common Azerbaijani / CIS shapes outside the literal 7 / 9 character words
  it.each(['AZE12345678', 'aze12345678', '4510123456', '4510 123456', '45 06 123456'])(
    '[M-4] passport shape %s is redacted',
    (shape) => {
      const r = clean(`my passport ${shape} thanks`);
      expect(r.text).toBe('my passport [PASSPORT] thanks');
      expect(r.redactions.passport).toBe(1);
    },
  );

  it.each(['1AB 2C3D', '1AB-2C3D', '5-ARXXK7', '1AB2C3 D'])(
    '[M-4] a FIN split by one space or hyphen (%s) is redacted',
    (shape) => {
      const r = clean(`fin ${shape} ok`);
      expect(r.text).toBe('fin [FIN] ok');
      expect(r.redactions.fin).toBe(1);
    },
  );

  it('[M-4] overlapping windows are redacted as a union, so no half of the FIN survives (the neighbouring word goes too: accepted over-redaction)', () => {
    const r = clean('fin 5ARX XK7 ok');
    expect(r.text).toBe('[FIN] ok');
    expect(r.redactions.fin).toBe(1);
  });

  it('[M-4] CONTROL: a date, scores, a longer digit run and plain words are not passports or FINs', () => {
    for (const text of [
      'call me on 12-03-2024 about it',
      'my score is 3.8 and 7.5 overall',
      'bring a big folder with you',
      'Order 12345678901 shipped',
    ])
      expect(clean(text)).toEqual({ text, redactions: { iban: 0, pan: 0, passport: 0, fin: 0 } });
  });

  it('the replacement tokens carry no digits (a redacted text can never match a pattern again)', () => {
    const out = clean('AZ21NABZ00000000137010001944 4111111111111111 AA1234567 5ARXXK7').text;
    expect(out).toBe('[IBAN] [CARD] [PASSPORT] [FIN]');
    expect(/\d/.test(out)).toBe(false);
    expect(clean(out).text).toBe(out);
  });
});

describe('[T6-M-A3][F-32][F-26] signed callback_data: applicant-bound, length-prefixed HMAC-SHA256 truncated to 16 bytes, expiring, at most 64 bytes', () => {
  const key = randomBytes(32);
  const applicant = '0190a1b2-0000-7000-8000-000000000001';
  const NOW = new Date('2027-03-01T10:00:00Z');
  const DAY = 86_400_000;
  const inDays = (n: number): Date => new Date(NOW.getTime() + n * DAY);

  it('CONTROL: a signed value verifies for the applicant it was made for and carries action and payload', () => {
    const data = signCallbackData(key, applicant, 'mute', 'app_123', inDays(30));
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    expect(verifyCallbackData(key, applicant, data, NOW)).toEqual({ action: 'mute', payload: 'app_123' });
    expect(
      verifyCallbackData(key, applicant, signCallbackData(key, applicant, 'ok', '', inDays(1)), NOW),
    ).toEqual({ action: 'ok', payload: '' });
  });

  it('the longest allowed action and payload still fit in 64 bytes', () => {
    const data = signCallbackData(key, applicant, 'a'.repeat(12), 'p'.repeat(23), inDays(30));
    expect(Buffer.byteLength(data)).toBe(64);
    expect(verifyCallbackData(key, applicant, data, NOW)).toBeDefined();
  });

  it('it is bound to the applicant, the key, the action, the payload AND the expiry', () => {
    const data = signCallbackData(key, applicant, 'mute', 'app_123', inDays(30));
    expect(verifyCallbackData(key, '0190a1b2-0000-7000-8000-000000000002', data, NOW)).toBeUndefined();
    expect(verifyCallbackData(randomBytes(32), applicant, data, NOW)).toBeUndefined();
    const [action, payload, expiry, mac] = data.split(':');
    expect(verifyCallbackData(key, applicant, `unmute:${payload}:${expiry}:${mac}`, NOW)).toBeUndefined();
    expect(verifyCallbackData(key, applicant, `${action}:app_124:${expiry}:${mac}`, NOW)).toBeUndefined();
    // a later expiry cannot be forged onto an old value (the expiry is inside the MAC)
    expect(verifyCallbackData(key, applicant, `${action}:${payload}:zzzz:${mac}`, NOW)).toBeUndefined();
    expect(
      verifyCallbackData(key, applicant, `${action}:${payload}:${expiry}:${'A'.repeat(22)}`, NOW),
    ).toBeUndefined();
  });

  it('[replay bound] a value is refused after its expiry (control: valid up to it), whatever the signature', () => {
    const data = signCallbackData(key, applicant, 'mute', 'app_123', inDays(30));
    expect(verifyCallbackData(key, applicant, data, inDays(29))).toBeDefined();
    expect(verifyCallbackData(key, applicant, data, inDays(30))).toBeDefined(); // the expiry is rounded UP to the hour
    expect(
      verifyCallbackData(key, applicant, data, new Date(inDays(30).getTime() + 2 * 3_600_000)),
    ).toBeUndefined();
    expect(verifyCallbackData(key, applicant, data, inDays(31))).toBeUndefined();
  });

  it('[canonical encoding] the MAC input is length-prefixed: fields that concatenate to the same bytes do not collide', () => {
    // with a bare delimiter or plain concatenation ('ab' + 'c' vs 'a' + 'bc') these two would hash the same input
    const one = signCallbackData(key, applicant, 'ab', 'c', inDays(5));
    const two = signCallbackData(key, applicant, 'a', 'bc', inDays(5));
    expect(one.split(':')[3]).not.toBe(two.split(':')[3]);
    const [, , expiry, mac] = one.split(':');
    expect(verifyCallbackData(key, applicant, `a:bc:${expiry}:${mac}`, NOW)).toBeUndefined();
  });

  it('forged, truncated, padded and oversized values are refused', () => {
    const data = signCallbackData(key, applicant, 'mute', 'app_123', inDays(30));
    for (const bad of [
      '',
      'mute',
      'mute:x',
      'mute:x:y',
      `${data}:extra`,
      data.slice(0, -1),
      `${data}A`,
      'x'.repeat(65),
    ])
      expect(verifyCallbackData(key, applicant, bad, NOW)).toBeUndefined();
  });

  it('the sender cannot make an unsignable shape', () => {
    expect(() => signCallbackData(key, applicant, 'Mute', '', inDays(1))).toThrow(RangeError);
    expect(() => signCallbackData(key, applicant, 'mute', 'has space', inDays(1))).toThrow(RangeError);
    expect(() => signCallbackData(key, applicant, 'a'.repeat(13), '', inDays(1))).toThrow(RangeError);
    expect(() => signCallbackData(key, applicant, 'mute', 'p'.repeat(24), inDays(1))).toThrow(RangeError);
  });
});

describe('[T6-M-A2][F-26] verifySecretToken', () => {
  it('accepts the exact secret and refuses anything else, including a missing, empty or longer header', () => {
    const secret = randomBytes(32).toString('base64url');
    expect(verifySecretToken(secret, secret)).toBe(true);
    for (const bad of [
      undefined,
      '',
      secret.slice(0, -1),
      `${secret}x`,
      secret.toUpperCase(),
      'x'.repeat(5000),
    ])
      expect(verifySecretToken(secret, bad)).toBe(false);
  });
});
