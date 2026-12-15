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

/**
 * [T6 M-C2b first commit][reviewer C2-M-2 (cycle-1 M-3 / R-1)][architect MC2 C2 section 5][guardrails: SEC-05.3 no PII/PCI before the database or a model, FIN-FB-01]
 * the shadow is an allow-list: a letter of Latin / Cyrillic / Greek stays a letter (Greek look-alikes and the dotless i fold to ASCII), a digit folds, and EVERYTHING
 * else (modifier letters U+0640 / U+02BC / U+02D0, the letters of any other script) is a separator. These rows each failed on the
 * deny-list shadow of M-C2a (the separator stayed a letter, `ΑZE12345678` stayed non-ASCII).
 */
describe('[T6-M-C2b][C2-M-2] the identifier shadow is an allow-list', () => {
  // U+0640 tatweel, U+02BC modifier letter apostrophe, U+02D0 modifier letter triangular colon (all \p{Lm}); the rest are letters of other scripts and a number sign
  const SEPARATORS: ReadonlyArray<[string, string]> = [
    ['U+0640 tatweel (Lm)', 'ـ'],
    ['U+02BC modifier letter apostrophe (Lm)', 'ʼ'],
    ['U+02D0 modifier letter triangle colon (Lm)', 'ː'],
    ['U+05D0 Hebrew alef (Lo)', 'א'],
    ['U+0531 Armenian Ayb (Lu)', 'Ա'],
    ['U+4E00 CJK ideograph (Lo)', '一'],
    ['U+0E01 Thai ko kai (Lo)', 'ก'],
  ];
  const PAN = '4111111111111111';
  const FIN = '5ARXXK7';
  const PASSPORT = 'AZE12345678';
  const join = (s: string, ch: string): string => [...s].join(ch);

  it.each([
    ['PAN groups joined by U+0640', '4111ـ1111ـ1111ـ1111', '[CARD]'],
    ['FIN with U+0640 between every character', join(FIN, 'ـ'), '[FIN]'],
    ['FIN with U+02BC between every character', join(FIN, 'ʼ'), '[FIN]'],
    ['FIN with U+02D0 between every character', join(FIN, 'ː'), '[FIN]'],
    ['Greek capital alpha in an AZE passport', 'ΑZE12345678', '[PASSPORT]'],
    ['Greek small omicron closing a FIN', '5ARXXKο', '[FIN]'],
    ['Greek letters for the whole FIN prefix (Ε Κ)', '5ΑRΧΧΚ7', '[FIN]'],
    ['dotless i in an IBAN country-free passport run', 'AZE12345678', '[PASSPORT]'],
  ])('%s is redacted whole', (_name, input, token) => {
    expect(scrubText(`x ${input} y`).text).toBe(`x ${token} y`);
  });

  describe.each(SEPARATORS)('%s between the characters', (_name, ch) => {
    it.each([
      ['a PAN', join(PAN, ch), '[CARD]'],
      ['a FIN', join(FIN, ch), '[FIN]'],
      ['an AZE passport number', join(PASSPORT, ch), '[PASSPORT]'],
      ['an IBAN', join(IBAN, ch), '[IBAN]'],
    ])('%s is redacted whole', (_what, input, token) => {
      expect(scrubText(`x ${input} y`).text).toBe(`x ${token} y`);
    });
  });

  it('CONTROL: az / ru text with schwa, dotless i, yo and short i is returned byte for byte', () => {
    for (const text of [
      'Əhməd, ıldırım, Ёлка, йод, çörək; şəhər 2027 üçün 3.8',
      'Mən BDU-da oxuyuram, FIN ayrıca',
      'Ёж и йога: ə ı ё й',
    ])
      expect(scrubText(text)).toEqual({ text, redactions: { iban: 0, pan: 0, passport: 0, fin: 0 } });
  });

  it('CONTROL: a word of Greek or of another script next to numbers is not an identifier and is stored unchanged', () => {
    for (const text of ['Ελλάδα 2027 και 12', 'שלום 123 עולם', 'ـــ 2027 ـــ'])
      expect(scrubText(text).text).toBe(text);
  });

  it('the words around a redacted identifier keep their diacritics and scripts', () => {
    expect(scrubText('Şəhər: Αθήνα, FIN 5ARXXKο — təşəkkür שלום').text).toBe(
      'Şəhər: Αθήνα, FIN [FIN] — təşəkkür שלום',
    );
  });

  it('matrix: every identifier x every separator x every Greek / Latin variant is redacted, and prose never is', () => {
    const identifiers: ReadonlyArray<[string, string]> = [
      [PAN, '[CARD]'],
      [FIN, '[FIN]'],
      [PASSPORT, '[PASSPORT]'],
      [IBAN, '[IBAN]'],
    ];
    let cases = 0;
    for (const [id, token] of identifiers)
      for (const [, ch] of SEPARATORS) {
        for (const wrap of ['', ' ', '(', '"'] as const) {
          expect(scrubText(`${wrap}${join(id, ch)}${wrap === '(' ? ')' : wrap}`).text).toBe(
            `${wrap}${token}${wrap === '(' ? ')' : wrap}`,
          );
          cases += 1;
        }
      }
    expect(cases).toBe(4 * SEPARATORS.length * 4);
  });
});

/**
 * [T6-M-C3][reviewer MC2B-C3 N-7 (N-5, C2-M-1)][guardrails: SEC-05.3 no PII/PCI before the database or a model] the linear-time guarantee is a SCALING test, not a wall-clock bound: a
 * millisecond bound is either flaky on a loaded host or so loose that a light-constant quadratic scan passes it (a bare `/a+b/` costs ~190 ms at 16 k). Quadrupling the input must
 * cost about 4x for a linear scan and 16x for a quadratic one; the bound is 8x on the best of several runs of the best of several trials, with a floor under the base time so timer resolution never decides.
 */
describe('[T6-M-C3][N-7] scrubText scales linearly', () => {
  const BASE = 8_000;
  const GROWTH = 4;
  const MAX_RATIO = 8;
  const FLOOR_MS = 1;
  const RUNS = 5;
  const TRIALS = 3;

  const best = (work: () => unknown): number => {
    work(); // warm-up
    let fastest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < RUNS; i += 1) {
      const started = performance.now();
      work();
      fastest = Math.min(fastest, performance.now() - started);
    }
    return fastest;
  };

  /**
   * How many times slower the `GROWTH`x larger input is: the base time floored (a sub-millisecond base cannot inflate the ratio), and the LOWEST of `TRIALS` independent
   * trials, each a best-of-`RUNS` pair. A collector pause or a noisy neighbour can spoil one trial of a linear scan (8.3x was seen once on a shared CI runner); it cannot
   * spoil all three, while a quadratic scan costs 16x in EVERY trial, so the control below is still flagged and the bound stays 8x.
   */
  const trials = (work: (size: number) => unknown): number[] =>
    Array.from(
      { length: TRIALS },
      () =>
        best(() => work(BASE * GROWTH)) /
        Math.max(
          best(() => work(BASE)),
          FLOOR_MS,
        ),
    );
  const growth = (work: (size: number) => unknown): number => Math.min(...trials(work));
  /** The control's twin: noise can only HIDE a quadratic cost in one trial (7.4x was seen once for a 16x scan), so the control asks whether ANY trial exposes it. */
  const worstGrowth = (work: (size: number) => unknown): number => Math.max(...trials(work));

  const SHAPES: ReadonlyArray<[string, (size: number) => string]> = [
    ['letter + combining marks', (n) => `a${'́'.repeat(n)}`],
    ['digit + grapheme joiner', (n) => '1͏'.repeat(n)],
    ['space + marks', (n) => ' ́'.repeat(n)],
    ['fillers', (n) => 'ㅤ'.repeat(n)],
    ['U+0640 run', (n) => 'ـ'.repeat(n)],
    ['Greek letters', (n) => 'Αβ'.repeat(n / 2)],
    ['Hebrew letters and digits', (n) => 'א1'.repeat(n / 2)],
    ['digit groups', (n) => '4111 '.repeat(n / 5)],
  ];

  it.each(SHAPES)('%s: 4x the input costs at most 8x the time', (_name, make) => {
    const ratio = growth((n) => scrubText(make(n)));
    expect(ratio).toBeLessThan(MAX_RATIO);
  });

  it('CONTROL: a quadratic scan with a light constant (the shape the old 1000 ms bound let through) is flagged by the same measure', () => {
    const quadratic = (text: string): number => {
      let hits = 0;
      for (let i = 0; i < text.length; i += 1)
        for (let j = i; j < text.length && j < i + text.length; j += 64)
          hits += text.charCodeAt(j) === 97 ? 1 : 0;
      return hits;
    };
    expect(worstGrowth((n) => quadratic('a'.repeat(n)))).toBeGreaterThan(MAX_RATIO);
  });
});
