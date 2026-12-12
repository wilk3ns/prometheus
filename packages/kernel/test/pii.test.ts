import { describe, expect, it } from 'vitest';
import {
  containsSensitiveText,
  normalizeRoutePath,
  redactSensitiveText,
  truncateCodePoints,
  type SensitiveKind,
} from '../src/index.js';

const kindsOf = (text: string): SensitiveKind[] => [...redactSensitiveText(text).kinds].sort();

/**
 * [T6 M-B2][ENG-T6 5.2 fb scrubber + tel assertZeroPiiOrSecrets][guardrails: FIN-FB-01 feedback holds no PII/PCI, analytics consent GR-ANA] one detector
 * for the feedback comment and the telemetry gate.
 */
describe('[T6-M-B2] redactSensitiveText', () => {
  it.each<[string, string, SensitiveKind]>([
    ['Luhn card number', 'my card is 4111 1111 1111 1111 thanks', 'CARD'],
    ['hyphenated card number', 'pan 5555-5555-5555-4444', 'CARD'],
    ['IBAN', 'IBAN AZ21NABZ00000000137010001944 please', 'IBAN'],
    ['AZ FIN', 'my fin is 5ARXK7M ok', 'FIN'],
    ['passport', 'passport AZE12345678 attached', 'PASSPORT'],
    ['e-mail', 'write to student.name+x@example.co.uk now', 'EMAIL'],
    ['phone', 'call +994 50 123 45 67 tomorrow', 'PHONE'],
    ['local phone', 'call 050 123 45 67', 'PHONE'],
    ['JWT', 'token eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl here', 'JWT'],
    ['bearer header', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789', 'JWT'],
    ['pay link path', 'I paid at /p/Zm9vYmFyYmF6cXV4 yesterday', 'LINK'],
    ['absolute pay link', 'see https://pay.example.eu/p/#Zm9vYmFyYmF6cXV4YWJj', 'LINK'],
    ['password statement', 'my password is hunter2hunter2', 'PASSWORD'],
    ['ru password', 'мой пароль: Qwerty12345', 'PASSWORD'],
    ['cvv', 'cvv 123 and exp 12/27', 'CVV'],
    ['cvc2 statement', 'CVC2: 4567', 'CVV'],
    ['MRZ line', 'P<AZEMAMMADOV<<ELNUR<<<<<<<<<<<<<<<<<<<<<<<<<', 'MRZ'],
  ])('%s is redacted (%s)', (_name, text, kind) => {
    const out = redactSensitiveText(text);
    expect(out.kinds, out.text).toContain(kind);
    expect(containsSensitiveText(text)).toBe(true);
    // none of the original secret value survives
    expect(out.text).not.toMatch(
      /4111|5555|NABZ|5ARXK7M|12345678|student\.name|\+994|050 123|eyJ|abcdefghijklmnop|Zm9vYmFy|hunter2|Qwerty|P<AZE/,
    );
  });

  it('a spliced or full-width identifier is read after NFKC and invisible-character removal', () => {
    expect(kindsOf('card 4111\u200B1111\u200B1111\u200B1111')).toContain('CARD');
    expect(kindsOf('mail me: ａｂｃ＠example.com')).toContain('EMAIL');
  });

  it('replacement tokens carry no digits', () => {
    const out = redactSensitiveText('fin 5ARXK7M, card 4111 1111 1111 1111, +994501234567').text;
    expect(out).not.toMatch(/\d/);
  });

  it.each([
    'The checklist was confusing but the counselor was helpful.',
    'IELTS 6.5 and GPA 3.5, a 120-credit degree, deadline 15 July 2027.',
    'Fee 150 EUR and 2 documents; it took 3 days.',
    'Cavab çox faydalı idi, təşəkkürlər!',
    'Ответ был полезным, спасибо.',
  ])('CONTROL: %j is left untouched', (text) => {
    expect(redactSensitiveText(text)).toEqual({ text, kinds: [] });
    expect(containsSensitiveText(text)).toBe(false);
  });

  it('truncateCodePoints never cuts a surrogate pair', () => {
    expect(truncateCodePoints('a😀b', 2)).toBe('a😀');
    expect(truncateCodePoints('abc', 5)).toBe('abc');
  });
});

describe('[T6-M-B2] normalizeRoutePath', () => {
  it.each([
    ['/wiki/programs/polimi-cs?token=abc#frag', '/wiki/programs/polimi-cs'],
    ['/p/Zm9vYmFyYmF6cXV4YWJj', '/p/[REDACTED]'],
    ['https://pay.example.eu/p/abcdefghijklmnop?x=1', '/p/[REDACTED]'],
    ['/orders/0190a4f2-7b3c-7cde-8f12-0123456789ab/receipt', '/orders/:id/receipt'],
    ['/applications/123456/checklist', '/applications/:n/checklist'],
    ['/auth/magic/aBcDeFgHiJkLmNoPqRsTuVwXyZ012345', '/auth/magic/:token'],
    ['landing', '/landing'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeRoutePath(input)).toBe(expected);
  });

  it('is at most 256 characters', () => {
    expect(normalizeRoutePath(`/${'a/'.repeat(400)}`)?.length).toBeLessThanOrEqual(256);
  });
});

/**
 * [T6 M-B2 fix cycle 1][reviewer M-1][guardrails: FIN-FB-01 feedback holds no PII/PCI, analytics zero-PII gate] separators, digits of other scripts,
 * look-alike letters: every spelling of a card, phone, FIN, IBAN, passport and password a person can type is read like its plain form.
 */
describe('[T6-M-B2-C1][M-1] scrubber bypasses are closed', () => {
  const PAN = '4111 1111 1111 1111';
  it.each<[string, string, SensitiveKind]>([
    ['PAN with slashes', '4111/1111/1111/1111', 'CARD'],
    ['PAN with underscores', '4111_1111_1111_1111', 'CARD'],
    ['PAN with commas', '4111,1111,1111,1111', 'CARD'],
    ['PAN with middle dots', '4111\u00b71111\u00b71111\u00b71111', 'CARD'],
    ['PAN with a bar and a double space', '4111|1111  1111 | 1111', 'CARD'],
    [
      'PAN in Arabic-Indic digits',
      '\u0664\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661 \u0661\u0661\u0661\u0661',
      'CARD',
    ],
    [
      'PAN in Devanagari digits',
      '\u096a\u0967\u0967\u0967-\u0967\u0967\u0967\u0967-\u0967\u0967\u0967\u0967-\u0967\u0967\u0967\u0967',
      'CARD',
    ],
    [
      'PAN in Bengali digits spliced with zero-width spaces',
      '\u09ea\u09e7\u09e7\u09e7\u200b\u09e7\u09e7\u09e7\u09e7 \u09e7\u09e7\u09e7\u09e7 \u09e7\u09e7\u09e7\u09e7',
      'CARD',
    ],
    ['phone with slashes', '994/50/123/45/67', 'PHONE'],
    ['local phone with slashes', '050/123/45/67', 'PHONE'],
    ['phone with underscores', '+994_50_123_45_67', 'PHONE'],
    ['FIN with an underscore', 'fin 1AB_2C3D ok', 'FIN'],
    ['FIN with a dot', 'fin 1AB.2C3D ok', 'FIN'],
    ['FIN with two spaces', 'fin 1AB  2C3D ok', 'FIN'],
    ['FIN split by a line break', 'fin 5ARX\nXK7 ok', 'FIN'],
    ['FIN spelled out letter by letter', 'fin 5 A R X X K 7 ok', 'FIN'],
    ['FIN with Cyrillic look-alike letters', 'fin 1\u0410\u04122\u04213D ok', 'FIN'],
    ['FIN written all in look-alikes', 'fin 5\u0410\u0420\u0425\u041a7\u041c ok', 'FIN'],
    ['passport with a hyphen', 'passport AZE-12345678', 'PASSPORT'],
    ['hyphenated IBAN', 'AZ21-NABZ-0000-0000-1370-1000-1944 thanks', 'IBAN'],
    ['dotted IBAN', 'AZ21.NABZ.0000.0000.1370.1000.1944 thanks', 'IBAN'],
    ['spaced IBAN', 'AZ21 NABZ 0000 0000 1370 1000 1944 thanks', 'IBAN'],
    ['bare Cyrillic password word', 'мой парол 12345', 'PASSWORD'],
    ['bare Latin password word', 'parol 12345', 'PASSWORD'],
  ])('%s is redacted (%s)', (_name, text, kind) => {
    const out = redactSensitiveText(text);
    expect(out.kinds, out.text).toContain(kind);
    expect(out.text, out.text).not.toMatch(/\d{3}|NABZ|1AB|2C3D|XK7|12345|\u0410|\u0412|\u0421/u);
  });

  it('the IBAN is cut at its registry length: the words after it stay', () => {
    expect(redactSensitiveText('AZ21-NABZ-0000-0000-1370-1000-1944 thanks a lot').text).toBe(
      '[IBAN] thanks a lot',
    );
  });

  it.each([
    'I rated it 5 out of 5, will recommend',
    'Fee 1,500 or 2,000 or 3,000 EUR',
    'IELTS 6.5; 3.5 GPA; 12.5 ECTS; room 3.12',
    'Lines 1, 2, 3, 4, 5, 6, 7, 8 were fine',
    'step_2',
    'checkout_step_2',
    'plan_pro_2027',
    'ab_test_3',
    'v2.0.1',
    'Кв 12 и дом 5, ответ был полезным',
    'Cavab \u00e7ox faydal\u0131 idi: 5/5',
    `${PAN.slice(0, 4)} is only a prefix`,
  ])('CONTROL: %j is left untouched', (text) => {
    expect(redactSensitiveText(text)).toEqual({ text, kinds: [] });
  });

  it('a look-alike letter in a plain Russian sentence is not changed (only a short token with a digit is read as an identifier)', () => {
    const text =
      'Спасибо, очень \u043f\u043e\u043b\u0435\u0437\u043d\u043e: \u0441\u0440\u043e\u043a 5 \u0434\u043d\u0435\u0439';
    expect(redactSensitiveText(text).text).toBe(text);
  });

  it('KNOWN OVER-REDACTION: a seven-character identifier-shaped word with one separator (pro_2027) reads as a FIN, as pro-2027 always did', () => {
    expect(redactSensitiveText('pro_2027').kinds).toEqual(['FIN']);
  });
});

/**
 * [T6 M-C1 first commit][reviewer M-B2 C2 N-1][guardrails: FIN-FB-01, analytics zero-PII] a percent-encoded route is decoded (twice at most) before
 * anything reads it, so `%20` and `%2540` cannot carry an identifier past the detector; what still holds an escape after two passes, or is not a
 * valid escape at all, is not stored (`null`).
 */
describe('[T6-M-C1][N-1] normalizeRoutePath decodes percent-escapes before the detector reads the path', () => {
  it.each<[string, string, SensitiveKind]>([
    ['/x/4111%201111%201111%201111', '/x/4111 1111 1111 1111', 'CARD'],
    ['/search/passport%20A12345678', '/search/passport A12345678', 'PASSPORT'],
    ['/x/john%2540example.com', '/x/john@example.com', 'EMAIL'],
    ['/x/john%40example.com', '/x/john@example.com', 'EMAIL'],
  ])('%s is read as %s', (input, decoded, kind) => {
    const path = normalizeRoutePath(input);
    expect(path).toBe(decoded);
    expect(kindsOf(path ?? '')).toContain(kind);
  });

  it.each(['/x/john%252540example.com', '/x/%E0%A4%A', '/x/50%', '/x/%zz'])(
    '%s is not stored (still escaped after two passes, or not a valid escape)',
    (input) => {
      expect(normalizeRoutePath(input)).toBeNull();
    },
  );

  it('an encoded query delimiter does not smuggle a query past the drop', () => {
    expect(normalizeRoutePath('/wiki/a%3Ftoken=abc')).toBe('/wiki/a');
    expect(normalizeRoutePath('/wiki/a%23frag')).toBe('/wiki/a');
  });

  /**
   * [T6 M-C1 cycle 2][reviewer H-1][guardrails: G8 zero-loss telemetry, analytics zero-PII] a control character, raw or produced by decoding, is
   * never stored: PostgreSQL refuses a NUL (22021) and the drain would stall behind it. Every C0 and C1 character, the lone surrogate, `%00`,
   * and the double-encoded `%2500` give `null`.
   */
  describe('[H-1] a control character is not a route', () => {
    const controls = [
      ...Array.from({ length: 0x20 }, (_, i) => i),
      0x7f,
      ...Array.from({ length: 0x20 }, (_, i) => 0x80 + i),
    ];
    const c0 = controls.filter((code) => code < 0x80);

    it('/x/a%00b and /x/a%2500b are null', () => {
      expect(normalizeRoutePath('/x/a%00b')).toBeNull();
      expect(normalizeRoutePath('/x/a%2500b')).toBeNull();
      expect(normalizeRoutePath('/x/a%252500b')).toBeNull();
    });

    it.each(controls)('raw code point %i in the path is null', (code) => {
      const ch = String.fromCodePoint(code);
      expect(normalizeRoutePath(`/x/a${ch}b`)).toBeNull();
      expect(normalizeRoutePath(`${ch}/x`)).toBeNull();
      expect(normalizeRoutePath(`/x/${ch}`)).toBeNull();
    });

    it.each(c0)('percent-encoded and double-encoded byte %i is null', (code) => {
      const hex = code.toString(16).padStart(2, '0');
      expect(normalizeRoutePath(`/x/a%${hex}b`)).toBeNull();
      expect(normalizeRoutePath(`/x/a%25${hex}b`)).toBeNull();
    });

    it('a C1 control encoded as UTF-8 (%C2%85, double-encoded) and a lone surrogate are null', () => {
      expect(normalizeRoutePath('/x/a%C2%85b')).toBeNull();
      expect(normalizeRoutePath('/x/a%25C2%2585b')).toBeNull();
      expect(normalizeRoutePath(`/x/a${String.fromCharCode(0xd800)}b`)).toBeNull();
    });

    it('a control character in the dropped query is null too (nothing ambiguous is stored)', () => {
      expect(normalizeRoutePath('/x?a=\u0000')).toBeNull();
    });

    it('CONTROL: a printable non-ASCII route and an encoded space are unchanged', () => {
      expect(normalizeRoutePath('/wiki/universitet-ə')).toBe('/wiki/universitet-ə');
      expect(normalizeRoutePath('/x/a%20b')).toBe('/x/a b');
    });
  });

  it('CONTROL: a path without an escape is unchanged', () => {
    expect(normalizeRoutePath('/wiki/programs/polimi-cs')).toBe('/wiki/programs/polimi-cs');
  });
});

/**
 * [T6 M-C1 first commit][reviewer M-B2 C2 N-5][guardrails: analytics zero-PII, availability] the detector reads a long run once: an adversarial
 * 32 000-character run of `a.` took 0.4 s to 1.5 s with the old e-mail and URL patterns (a match attempt per start position); linear it is a few ms.
 */
describe('[T6-M-C1][N-5] redactSensitiveText is linear on long adversarial runs', () => {
  it.each([
    ['letters', 'a'.repeat(32_000)],
    ['dotted letters', 'a.'.repeat(16_000)],
    ['local part, @, dotted domain', `x@${'a.'.repeat(16_000)}`],
  ])(
    '%s: 32 000 characters in well under a second (a quadratic scan takes tens of seconds)',
    (_name, text) => {
      redactSensitiveText(text);
      const started = performance.now();
      redactSensitiveText(text);
      expect(performance.now() - started).toBeLessThan(1_500); // a wall-clock bound is a regression guard, not a benchmark: 10x headroom for a loaded host
    },
  );

  it('CONTROL: the lookbehinds change no match (an e-mail and a link after a word boundary are still found)', () => {
    expect(kindsOf('mail me: john.doe+x@example.com now')).toEqual(['EMAIL']);
    expect(kindsOf('see (https://evil.example/x) now')).toEqual(['LINK']);
    expect(kindsOf('see HTTPS://EVIL.example/x now')).toEqual(['LINK']);
  });
});

/**
 * [T6 M-C2a first commit][reviewer M-C1 C2 R-1][guardrails: analytics zero-PII, SEC-05.3] `redactSensitiveText` runs every pattern on the same NFD shadow
 * copy as `scrubText`: an object-replacement, replacement or private-use character, a reversed question mark or a Tibetan tsheg between the digits of a
 * phone or card number does not hide it, and an accented letter inside a FIN or IBAN does not cut it; the words around keep their diacritics.
 */
describe('[T6-M-C2a][R-1] redactSensitiveText reads the shadow copy and writes into the original', () => {
  const GAPS = ['\uFFFC', '\uFFFD', '\uE000', '\u2E2E', '\u0F0B'];
  it.each(GAPS)('U+%s between the digits of a card number and of a phone number', (gap) => {
    expect(redactSensitiveText(`card ${[...'4111111111111111'].join(gap)} ok`).text).toBe('card [CARD] ok');
    expect(redactSensitiveText(`call ${[...'994501234567'].join(gap)} ok`).text).toBe('call [PHONE] ok');
  });
  it('an accented FIN letter and an accented IBAN are redacted whole; az / ru words around them are stored unchanged', () => {
    expect(redactSensitiveText('Şəhər 5ÁRXXK7 üçün').text).toBe('Şəhər [FIN] üçün');
    expect(redactSensitiveText('Ödəniş AZ21NÁBZ00000000137010001944 sonra').text).toBe('Ödəniş [IBAN] sonra');
  });
  it('CONTROL: prose with non-ASCII punctuation, symbols and diacritics is unchanged', () => {
    for (const text of ['Salam, necəsən? Bakı · Gəncə — 3 təlim; €2027 plan', 'Ёлка и йод… всё хорошо'])
      expect(redactSensitiveText(text).text).toBe(text.normalize('NFKC'));
  });
});
