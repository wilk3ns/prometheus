import { describe, expect, it } from 'vitest';
import { scrubText } from '../src/index.js';

const IBAN = 'AZ21NABZ00000000137010001944';

/** Full-width form of every ASCII letter and digit (what NFKC folds back). */
const fullwidth = (s: string): string =>
  s.replace(/[A-Za-z0-9]/g, (c) => String.fromCodePoint(c.codePointAt(0)! + 0xfee0));

const grouped = (s: string, sep: string): string => s.replace(/(.{4})(?=.)/g, `$1${sep}`);

/**
 * [T6 M-C1 first commit][reviewer M-B2 C2 N-2][guardrails: FIN-FB-01, SEC-05.3 no PII/PCI before the database or a model] the standalone scrubber
 * (Telegram turn text, counselor composition) reads text the way the kernel's `redactSensitiveText` does: NFKC, invisible characters removed, every
 * Unicode space is a space, and a card number may be split by `:` `+` `;`.
 */
describe('[T6-M-C1][N-2] scrubText reads normalised text', () => {
  it.each<[string, string, string]>([
    ['zero-width space inside a PAN', '4111​1111​1111​1111', '[CARD]'],
    ['soft hyphen inside a PAN', '4111­1111­1111­1111', '[CARD]'],
    ['zero-width joiner inside a FIN', '5AR‍XXK7', '[FIN]'],
    ['BOM inside a passport number', 'AA﻿1234567', '[PASSPORT]'],
    ['full-width IBAN (letters and digits)', fullwidth(IBAN), '[IBAN]'],
    ['NBSP-grouped IBAN', grouped(IBAN, ' '), '[IBAN]'],
    ['U+202F-grouped IBAN', grouped(IBAN, ' '), '[IBAN]'],
    ['thin-space-grouped IBAN', grouped(IBAN, ' '), '[IBAN]'],
    ['PAN with colons', '4111:1111:1111:1111', '[CARD]'],
    ['PAN with plus signs', '4111+1111+1111+1111', '[CARD]'],
    ['PAN with semicolons', '4111;1111;1111;1111', '[CARD]'],
    ['PAN grouped with U+202F', '4111 1111 1111 1111', '[CARD]'],
  ])('%s is redacted whole', (_name, input, token) => {
    const out = scrubText(`x ${input} y`).text;
    expect(out).toBe(`x ${token} y`);
    expect(out).not.toMatch(/\d/);
  });

  it('CONTROL: prose, other scripts and plain numbers are returned unchanged', () => {
    for (const text of [
      'Hello! I want to study computer science in Poland in 2027. My GPA is 3.8.',
      'Привет, мир: как оформить визу?',
      'Salam, vizaya necə müraciət edim?',
      'Time 10:30; room 3+1; call me at five',
    ])
      expect(scrubText(text)).toEqual({ text, redactions: { iban: 0, pan: 0, passport: 0, fin: 0 } });
  });
});
