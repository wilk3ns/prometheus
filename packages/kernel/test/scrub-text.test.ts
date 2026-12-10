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

/**
 * [T6 M-C1 cycle 2][reviewer M-1][guardrails: SEC-05.3 no PII/PCI before the database or a model, FIN-FB-01] an identifier with a character that
 * renders as nothing (a combining mark, the grapheme joiner, a variation selector, a Hangul filler, the blank Braille cell) between its characters is
 * redacted whole. A combining acute (U+0301) is placed after digits only in `spliced`: after a Latin letter NFKC composes the pair into one accented letter,
 * which the NFD shadow copy reads as its base letter again (R-1: the accented-letter probes below).
 */
describe('[T6-M-C1][M-1] scrubText strips spliced marks and fillers', () => {
  const SPLICERS: ReadonlyArray<[string, string]> = [
    ['U+0301 combining acute', '́'],
    ['U+034F combining grapheme joiner', '͏'],
    ['U+FE0F variation selector-16', '️'],
    ['U+FE00 variation selector-1', '︀'],
    ['U+3164 Hangul filler', 'ㅤ'],
    ['U+2800 Braille blank', '⠀'],
    ['U+115F Hangul choseong filler', 'ᅟ'],
    ['U+1160 Hangul jungseong filler', 'ᅠ'],
    ['U+FFA0 halfwidth Hangul filler', 'ﾠ'],
  ];
  const PAN = '4111111111111111';
  const FIN = '5ARXXK7';
  const PASSPORT = 'AZE12345678';

  /** `ch` after every character that is not a letter that would compose with it. */
  const spliced = (s: string, ch: string): string =>
    [...s].map((c) => (ch === '́' && /[A-Za-z]/.test(c) ? c : `${c}${ch}`)).join('');

  describe.each(SPLICERS)('%s', (_name, ch) => {
    it('a full PAN is redacted', () => {
      expect(scrubText(`card ${spliced(PAN, ch)} ok`).text).toBe('card [CARD] ok');
    });
    it('an IBAN is redacted', () => {
      expect(scrubText(`pay ${spliced(IBAN, ch)} ok`).text).toBe('pay [IBAN] ok');
    });
    it('an AZE passport number is redacted', () => {
      const out = scrubText(`pass ${spliced(PASSPORT, ch)} ok`).text;
      expect(out).toBe('pass [PASSPORT] ok');
    });
    it('a FIN is redacted', () => {
      expect(scrubText(`fin ${spliced(FIN, ch)} ok`).text).toBe('fin [FIN] ok');
    });
    it('a mark on a gap between PAN groups does not hide it', () => {
      expect(scrubText(`4111 ${ch}1111 ${ch}1111 ${ch}1111`).text).toBe('[CARD]');
    });
  });

  it('CONTROL: a mark on a letter of a mark-bearing script stays (Devanagari, Arabic), and az / ru prose is unchanged', () => {
    for (const text of ['नमस्ते दुनिया', 'مَرْحَبًا', 'Salam, vizaya necə müraciət edim?', 'Ёлка и йод'])
      expect(scrubText(text).text).toBe(text);
  });

  it.each([
    ['letter + combining marks', `a${'́'.repeat(16_000)}`],
    ['digit + grapheme joiner', '1͏'.repeat(16_000)],
    ['space + marks', ' ́'.repeat(16_000)],
    ['fillers', 'ㅤ'.repeat(32_000)],
  ])('N-5 timing bound: %s, 16 to 32k characters, in the low milliseconds', (_name, text) => {
    scrubText(text);
    const started = performance.now();
    scrubText(text);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

/**
 * [T6 M-C2a first commit][reviewer M-C1 C2 R-1][guardrails: SEC-05.3 no PII/PCI before the database or a model, FIN-FB-01] identifier detection runs on an NFD
 * shadow copy (marks, private-use characters and U+FFF9..U+FFFD removed, non-ASCII punctuation read as a space) and a redaction replaces the span of the
 * ORIGINAL text, so what is not an identifier keeps its diacritics.
 */
describe('[T6-M-C2a][R-1] scrubText detects on an NFD shadow copy and writes into the original', () => {
  const GAPS: ReadonlyArray<[string, string]> = [
    ['U+FFFC object replacement', '￼'],
    ['U+FFFD replacement character', '�'],
    ['U+E000 private use', ''],
    ['U+F8FF private use', ''],
    ['U+FFF9 interlinear annotation anchor', '￹'],
    ['U+2E2E reversed question mark', '⸮'],
    ['U+0F0B Tibetan tsheg', '་'],
  ];
  const between = (s: string, ch: string): string => [...s].join(ch);

  describe.each(GAPS)('%s between the characters', (_name, ch) => {
    it('a PAN is redacted whole', () => {
      expect(scrubText(`card ${between('4111111111111111', ch)} ok`).text).toBe('card [CARD] ok');
    });
    it('a FIN is redacted whole', () => {
      expect(scrubText(`fin ${between('5ARXXK7', ch)} ok`).text).toBe('fin [FIN] ok');
    });
    it('an AZE passport number is redacted whole', () => {
      expect(scrubText(`pass ${between('AZE12345678', ch)} ok`).text).toBe('pass [PASSPORT] ok');
    });
    it('an IBAN is redacted whole', () => {
      expect(scrubText(`pay ${between(IBAN, ch)} ok`).text).toBe('pay [IBAN] ok');
    });
  });

  it.each<[string, string, string]>([
    ['a FIN letter with an acute', '5ÁRXXK7', '[FIN]'],
    ['an AZE passport with an accented E', 'AZÉ 12345678', '[PASSPORT]'],
    [
      'an accented IBAN is cut at its registry length, not at the accent',
      `AZ21NÁBZ${IBAN.slice(8)}`,
      '[IBAN]',
    ],
    ['a decomposed accent (NFD input)', '5ÁRXXK7', '[FIN]'],
  ])('%s is redacted whole', (_name, input, token) => {
    expect(scrubText(`x ${input} y`).text).toBe(`x ${token} y`);
  });

  it('the words around an accented IBAN keep their diacritics', () => {
    expect(scrubText(`Ödəniş: AZ21NÁBZ${IBAN.slice(8)} üçün`).text).toBe('Ödəniş: [IBAN] üçün');
  });

  it('CONTROL: az and ru diacritics outside an identifier are stored unchanged, an identifier inside a sentence is cut out of it', () => {
    expect(scrubText('Şəhər: Bakı, ünvan ğüçlü. Ёлка и йод. FIN 5ARXXK7 — təşəkkür').text).toBe(
      'Şəhər: Bakı, ünvan ğüçlü. Ёлка и йод. FIN [FIN] — təşəkkür',
    );
  });

  it('CONTROL: punctuation and symbols between words never form an identifier', () => {
    for (const text of ['one;two', 'price €2027 plan', 'a⸮b⸮c', 'Bakı · Gəncə · Sumqayıt'])
      expect(scrubText(text).text).toBe(text);
  });
});
