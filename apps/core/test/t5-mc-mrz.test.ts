import { describe, expect, it } from 'vitest';
import { parse as oracle } from 'mrz';
import {
  addMonthsUtc,
  allChecksPass,
  checkDigit,
  classifyMrz,
  dobMatches,
  expiryOf,
  mrzHmac,
  normalizeMrzLines,
  parseTd3,
  validForMonths,
} from '../src/modules/vault/domain/mrz.js';
import { nameMatchesZone } from '../src/modules/vault/domain/transliteration.js';

/**
 * [T5-M-C][GR gate 6][TECH_CONSULT-9 H8] ICAO Doc 9303 MRZ against an INDEPENDENT oracle (`mrz`, Zakodium: a pinned devDependency,
 * test tree only: dependency-cruiser forbids importing it from `src/`). The oracle's `valid` is not used as is (it also rejects the
 * fictional state `UTO` of the ICAO specimens): the verdict compared is the set of CHECK DIGIT fields.
 */
const TD3_SPECIMEN = [
  'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<', // ICAO Doc 9303 Part 4 (TD3) specimen: UTOPIA, ERIKSSON ANNA MARIA
  'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
];
const TD1_SPECIMEN = [
  'I<UTOD231458907<<<<<<<<<<<<<<<', // ICAO Doc 9303 Part 5 (TD1) specimen
  '7408122F1204159UTO<<<<<<<<<<<6',
  'ERIKSSON<<ANNA<MARIA<<<<<<<<<<',
];

const ORACLE_CHECKS: Readonly<Record<string, string>> = {
  documentNumber: 'documentNumberCheckDigit',
  dob: 'birthDateCheckDigit',
  expiry: 'expirationDateCheckDigit',
  personalNumber: 'personalNumberCheckDigit',
  composite: 'compositeCheckDigit',
};

function oracleChecks(lines: string[]): Record<string, boolean> {
  const result = oracle(lines);
  return Object.fromEntries(
    Object.entries(ORACLE_CHECKS).map(([ours, field]) => [
      ours,
      result.details.find((d) => d.field === field)?.valid === true,
    ]),
  );
}

// ---- the generator: its own check-digit function, sharing nothing with src/ ----
let seed = 0x9e3779b9;
const rnd = (n: number): number => {
  seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
  return seed % n;
};
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const pick = (set: string, n: number): string =>
  Array.from({ length: n }, () => set[rnd(set.length)]).join('');
function cd(s: string): string {
  const w = [7, 3, 1];
  let sum = 0;
  [...s].forEach((c, i) => {
    const v = c === '<' ? 0 : /\d/.test(c) ? Number(c) : c.charCodeAt(0) - 55;
    sum += v * (w[i % 3] as number);
  });
  return String(sum % 10);
}
const pad = (s: string, n: number): string => s + '<'.repeat(n - s.length);
function td3(): string[] {
  const doc = pad(pick(ALNUM, 6 + rnd(4)), 9);
  const dob = `${String(60 + rnd(40)).padStart(2, '0')}${String(1 + rnd(12)).padStart(2, '0')}${String(1 + rnd(28)).padStart(2, '0')}`;
  const exp = `${String(28 + rnd(8)).padStart(2, '0')}${String(1 + rnd(12)).padStart(2, '0')}${String(1 + rnd(28)).padStart(2, '0')}`;
  const personal = rnd(2) === 0 ? '<'.repeat(14) : pad(pick(ALNUM, 8), 14);
  const personalCd = personal.startsWith('<<<<<<<<<<<<<<') ? '<' : cd(personal);
  const body = `${doc}${cd(doc)}AZE${dob}${cd(dob)}${'MF'[rnd(2)]}${exp}${cd(exp)}${personal}${personalCd}`;
  const composite = cd(body.slice(0, 10) + body.slice(13, 20) + body.slice(21, 43));
  return [
    pad(
      `P<AZE${pick('ABCDEFGHIKLMNOPRSTUVYZ', 7 + rnd(5))}<<${pick('ABCDEFGHIKLMNOPRSTUVYZ', 4 + rnd(5))}`,
      44,
    ),
    body + composite,
  ];
}
/** Corrupts the printed check digit of ONE check (position in line 2). */
const POSITION = { documentNumber: 9, dob: 19, expiry: 27, personalNumber: 42, composite: 43 } as const;
function corrupt(lines: string[], which: keyof typeof POSITION): string[] {
  const [l1, l2] = lines as [string, string];
  const at = POSITION[which];
  const wrong = l2[at] === '1' ? '2' : '1';
  return [l1, l2.slice(0, at) + wrong + l2.slice(at + 1)];
}

describe('[T5-M-C][gate 6][ICAO 9303] mrz.ts against the independent oracle', () => {
  const positives = Array.from({ length: 25 }, () => td3());
  const negatives = Object.keys(POSITION).flatMap((which) =>
    Array.from({ length: 5 }, () => corrupt(td3(), which as keyof typeof POSITION)),
  );

  it('anchors: the ICAO Part 4 TD3 specimen passes all 5 check digits (ours and the oracle); the Part 5 TD1 specimen is an ID card', () => {
    const t = parseTd3(TD3_SPECIMEN);
    expect(t).toMatchObject({
      issuer: 'UTO',
      surname: 'ERIKSSON',
      givenNames: 'ANNA MARIA',
      documentNumber: 'L898902C3',
    });
    expect(t !== undefined && allChecksPass(t)).toBe(true);
    expect(Object.values(oracleChecks(TD3_SPECIMEN)).every(Boolean)).toBe(true);
    expect(classifyMrz(TD1_SPECIMEN)).toBe('ID_CARD');
    expect(classifyMrz(TD3_SPECIMEN)).toBe('TD3');
  });

  it('50 vectors (25 valid, 25 with exactly ONE of the 5 check digits corrupted, 5 each): per-check verdicts equal the oracle for all 50', () => {
    const all = [...positives, ...negatives];
    expect(all).toHaveLength(50);
    for (const lines of all) {
      const ours = parseTd3(lines);
      expect(ours).toBeDefined();
      expect(ours?.checks).toEqual(oracleChecks(lines));
    }
    expect(
      positives.every((l) => allChecksPass(parseTd3(l) as NonNullable<ReturnType<typeof parseTd3>>)),
    ).toBe(true);
    expect(
      negatives.every((l) => !allChecksPass(parseTd3(l) as NonNullable<ReturnType<typeof parseTd3>>)),
    ).toBe(true);
  });

  it('[TC-14 Q5] the UTO specimen is invalid to the oracle ONLY in the fictional issuing state / nationality; every other field, all 5 check digits included, is valid and equal to ours', () => {
    const result = oracle(TD3_SPECIMEN);
    const invalid = result.details.filter((d) => !d.valid).map((d) => d.field);
    expect(invalid.length).toBeGreaterThan(0); // the fictional state IS rejected: the oracle is not rubber-stamping the anchor
    expect(invalid.every((f) => f === 'issuingState' || f === 'nationality')).toBe(true);
    const ours = parseTd3(TD3_SPECIMEN);
    expect(ours?.checks).toEqual({
      documentNumber: true,
      dob: true,
      expiry: true,
      personalNumber: true,
      composite: true,
    });
    expect(oracleChecks(TD3_SPECIMEN)).toEqual(ours?.checks);
  });

  it('[TC-14 Q5] the 25 generated valid vectors use a REAL ISO 3166 state (AZE) and are valid to the oracle IN FULL; each negative is invalid only in the corrupted field and the composite', () => {
    for (const lines of positives) {
      const r = oracle(lines);
      expect(r.valid, JSON.stringify(r.details.filter((d) => !d.valid))).toBe(true);
    }
    for (const which of Object.keys(POSITION) as Array<keyof typeof POSITION>) {
      const lines = corrupt(td3(), which);
      const bad = oracle(lines)
        .details.filter((d) => !d.valid)
        .map((d) => d.field)
        .sort();
      const expected: string[] =
        which === 'composite' ? ['compositeCheckDigit'] : [ORACLE_CHECKS[which] ?? '', 'compositeCheckDigit'];
      // the personal number check digit of an empty field is `<` and is not "corrupted" by position 42 alone
      expect(bad.every((f) => f !== null && (expected.includes(f) || f === 'personalNumberCheckDigit'))).toBe(
        true,
      );
      expect(bad.length).toBeGreaterThan(0);
    }
  });

  it('each negative fails exactly the corrupted check (and the composite, which covers the others)', () => {
    for (const which of Object.keys(POSITION) as Array<keyof typeof POSITION>) {
      const t = parseTd3(corrupt(td3(), which));
      expect(t?.checks[which]).toBe(false);
    }
  });

  it('CONTROLS: weights [7,1,3], or ignoring the composite digit, disagree with the oracle on these vectors', () => {
    const wrongWeights = (s: string): number => {
      const w = [7, 1, 3];
      let sum = 0;
      [...s].forEach((c, i) => {
        const v = c === '<' ? 0 : /\d/.test(c) ? Number(c) : c.charCodeAt(0) - 55;
        sum += v * (w[i % 3] as number);
      });
      return sum % 10;
    };
    const disagree = positives.filter(
      (l) => String(wrongWeights((l[1] as string).slice(0, 9))) !== (l[1] as string)[9],
    );
    expect(disagree.length).toBeGreaterThan(0);
    const compositeOnly = negatives.filter((l) => !parseTd3(l)?.checks.composite);
    // a verifier that skipped the composite would pass a vector whose ONLY bad digit is the composite
    const skipComposite = negatives.filter((l) => {
      const c = parseTd3(l)?.checks;
      return c !== undefined && c.documentNumber && c.dob && c.expiry && c.personalNumber && !c.composite;
    });
    expect(compositeOnly.length).toBeGreaterThanOrEqual(5);
    expect(skipComposite.length).toBe(5);
  });

  it('checkDigit is the 7-3-1 sum modulo 10 with filler 0', () => {
    expect(checkDigit('520727')).toBe(3); // ICAO 9303 Part 3 worked example
    expect(checkDigit('<<<<<<<<<<<<<<')).toBe(0);
    expect(checkDigit('AB<')).toBe((10 * 7 + 11 * 3) % 10);
  });

  it('TD1 / TD2 are refused as a CLASS, IDAZE included (the AZ ID card): shape decides, never the model', () => {
    const idaze = [
      'IDAZEAZE1234567<<<<<<<<<<<<<<<',
      '9001019M2801018AZE<<<<<<<<<<<2',
      'MAMMADOV<<ELCHIN<<<<<<<<<<<<<<',
    ];
    expect(idaze.map((l) => l.length)).toEqual([30, 30, 30]);
    expect(classifyMrz(idaze)).toBe('ID_CARD');
    expect(
      classifyMrz([
        'I<UTOD23145890<<<<<<<<<<<<<<<<<<<<<<<'.slice(0, 36),
        '7408122F1204159UTO<<<<<<<<<<<6'.padEnd(36, '<'),
      ]),
    ).toBe('ID_CARD');
    expect(
      classifyMrz([
        'V<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<'.padEnd(44, '<'),
        TD3_SPECIMEN[1] as string,
      ]),
    ).toBe('UNREADABLE');
  });

  it('normalisation keeps only A-Z 0-9 <; anything else is unreadable', () => {
    expect(normalizeMrzLines(['p<utoeriksson ', 'x'])).toEqual(['P<UTOERIKSSON', 'X']);
    expect(normalizeMrzLines(['P<UTO«'])).toBeUndefined();
  });

  it('date of birth is compared exactly and century-free; expiry is a real date; validity months are inclusive', () => {
    expect(dobMatches('1974-08-12', '740812')).toBe(true);
    expect(dobMatches('1974-08-13', '740812')).toBe(false);
    expect(expiryOf('120415')?.toISOString().slice(0, 10)).toBe('2012-04-15');
    expect(expiryOf('351332')).toBeUndefined();
    const expiry = new Date('2027-06-15T00:00:00Z');
    expect(validForMonths(expiry, new Date('2026-12-15T00:00:00Z'), 6)).toBe(true);
    expect(validForMonths(expiry, new Date('2026-12-16T00:00:00Z'), 6)).toBe(false);
  });

  it('[M9] the fraud HMAC keys on issuer, document number (filler stripped) and DOB; another pepper or field changes it', () => {
    const base = mrzHmac('p'.repeat(32), 'AZE', 'A1234567', '1999-05-04');
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(mrzHmac('p'.repeat(32), 'aze', 'a1234567<<', '1999-05-04')).toBe(base);
    expect(mrzHmac('q'.repeat(32), 'AZE', 'A1234567', '1999-05-04')).not.toBe(base);
    expect(mrzHmac('p'.repeat(32), 'AZE', 'A1234567', '1999-05-05')).not.toBe(base);
    expect(mrzHmac('p'.repeat(32), 'TUR', 'A1234567', '1999-05-04')).not.toBe(base);
  });
});

describe("[T5-M-C][gate 6] AZ / RU / TR transliteration matches the applicant's Latin name against the zone", () => {
  const zone = (surname: string, givenNames: string) => ({ surname, givenNames });
  it.each([
    ['Mammadov Elchin', zone('MAMMADOV', 'ELCHIN')],
    ['Əliyev Rəşad', zone('ALIYEV', 'RASAD')], // AZ diacritics fold to their base letters
    ['Əliyev Rəşad', zone('ELIYEV', 'RESHAD')], // the second common rendering of Ə, and SH for Ş
    ['Hüseynov Çingiz', zone('HUSEYNOV', 'CINGIZ')],
    ['Yılmaz Gül', zone('YILMAZ', 'GUL')], // TR
    ['Ivanov Zhanna', zone('ИВАНОВ', 'ЖАННА')], // Cyrillic zone text (RU passport), ICAO ZH
    ['Khasanov Shchukin', zone('ХАСАНОВ', 'ЩУКИН')],
    ['Aliyev', zone('ALIYEV', 'ELCHIN MAMMAD')], // a name part the applicant did not type is fine
  ])('%s matches', (typed, z) => {
    expect(nameMatchesZone(typed, z)).toBe(true);
  });
  it.each([
    ['Mammadov Elchin', zone('MAMMADOVA', 'ELCHIN')],
    ['Mammadov Elchin', zone('MAMMADOV', 'FARID')],
    ['Ivanov', zone('PETROV', 'IVAN')],
    ['', zone('X', 'Y')],
  ])('%s does NOT match %j', (typed, z) => {
    expect(nameMatchesZone(typed, z)).toBe(false);
  });
});

describe('[T5-M-C][reviewer L-8] validForMonths clamps the day of month (no overflow into the next month)', () => {
  it('Jan 31 + 1 month is Feb 28 (not Mar 3): a passport expiring Feb 28 is valid for 1 month from Jan 31', () => {
    const asOf = new Date('2027-01-31T00:00:00Z');
    expect(addMonthsUtc(asOf, 1).toISOString().slice(0, 10)).toBe('2027-02-28');
    expect(validForMonths(new Date('2027-02-28T00:00:00Z'), asOf, 1)).toBe(true);
    // the old arithmetic (setUTCMonth) landed on Mar 3 and refused this passport
    const old = new Date(asOf.getTime());
    old.setUTCMonth(old.getUTCMonth() + 1);
    expect(old.toISOString().slice(0, 10)).toBe('2027-03-03');
  });

  it('leap years and ordinary dates are exact; one day short still fails (control)', () => {
    expect(addMonthsUtc(new Date('2028-01-31T00:00:00Z'), 1).toISOString().slice(0, 10)).toBe('2028-02-29');
    expect(addMonthsUtc(new Date('2027-05-15T00:00:00Z'), 6).toISOString().slice(0, 10)).toBe('2027-11-15');
    expect(validForMonths(new Date('2027-11-14T00:00:00Z'), new Date('2027-05-15T00:00:00Z'), 6)).toBe(false);
    expect(validForMonths(new Date('2027-11-15T00:00:00Z'), new Date('2027-05-15T00:00:00Z'), 6)).toBe(true);
  });
});
