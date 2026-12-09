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
    expect(normalizeRoutePath(`/${'a/'.repeat(400)}`).length).toBeLessThanOrEqual(256);
  });
});
