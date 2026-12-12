import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createPslMatcher,
  parsePublicSuffixList,
  PslRuleError,
  pslAgeVerdict,
  renderPslData,
  validateAllowlistHost,
  type PslMatch,
} from '../src/index.js';

/**
 * [T6 M-C2b][R3 ARCHITECT-MC2B-PART2-RULINGS, COMM-ARCH-T6-OPTION-B section 3.2 item 1] the Public Suffix List algorithm (wildcard, exception, ICANN / PRIVATE),
 * measured on a small hand-written list in the format of the real one, plus every false negative the embedded approximation had. The real list's own test
 * vectors run in `psl-vendored.test.ts` once the file is vendored.
 */
const FIXTURE = fileURLToPath(new URL('./fixtures/psl-fixture.dat', import.meta.url));
const rules = parsePublicSuffixList(readFileSync(FIXTURE, 'utf8'));
const lookup = createPslMatcher(rules);
const OPTIONS = { publicBaseDomain: 'prometheus.example.org', suffixLookup: lookup } as const;
const refusal = (host: string): string | undefined => {
  const v = validateAllowlistHost(host, OPTIONS);
  return v.ok ? undefined : v.code;
};

describe('[T6-M-C2b][G8] parsePublicSuffixList', () => {
  it('reads the two sections apart, in ASCII, ignoring comments, blanks and text after whitespace', () => {
    expect(rules.icann).toContain('xn--p1ai');
    expect(rules.icann).toContain('cy');
    expect(rules.icann).toContain('!city.kobe.jp');
    expect(rules.icann).not.toContain('herokuapp.com');
    expect(rules.private).toContain('herokuapp.com');
    expect(rules.private).toContain('*.compute.example.net');
    expect(rules.icann.every((r) => !r.startsWith('//') && !/\s/.test(r))).toBe(true);
  });

  it.each([
    ['a rule outside a section', 'com\n'],
    ['an unbalanced marker', '// ===END ICANN DOMAINS===\n'],
    ['a section never closed', '// ===BEGIN ICANN DOMAINS===\ncom\n'],
    ['a list without its PRIVATE section', '// ===BEGIN ICANN DOMAINS===\ncom\n// ===END ICANN DOMAINS===\n'],
    [
      'a duplicate rule',
      '// ===BEGIN ICANN DOMAINS===\ncom\ncom\n// ===END ICANN DOMAINS===\n// ===BEGIN PRIVATE DOMAINS===\n// ===END PRIVATE DOMAINS===\n',
    ],
    [
      'a wildcard that is not leftmost',
      '// ===BEGIN ICANN DOMAINS===\na.*.com\n// ===END ICANN DOMAINS===\n// ===BEGIN PRIVATE DOMAINS===\n// ===END PRIVATE DOMAINS===\n',
    ],
  ])('refuses %s', (_name, text) => {
    expect(() => createPslMatcher(parsePublicSuffixList(text))).toThrow(PslRuleError);
  });
});

describe('[T6-M-C2b][G8] the PSL algorithm (vectors of the PSL test file, on the fixture list)', () => {
  const vector = (host: string, suffix: string, registrable: string | null): void => {
    const m: PslMatch = lookup(host);
    expect({ suffix: m.suffix, registrable: m.registrable }).toEqual({ suffix, registrable });
  };

  it('plain rules', () => {
    vector('com', 'com', null);
    vector('example.com', 'com', 'example.com');
    vector('www.example.com', 'com', 'example.com');
    vector('edu.pl', 'edu.pl', null);
    vector('pw.edu.pl', 'edu.pl', 'pw.edu.pl');
    vector('www.pw.edu.pl', 'edu.pl', 'pw.edu.pl');
  });

  it('the implicit * rule: a TLD that is not listed is a suffix of one label', () => {
    expect(lookup('example.example')).toEqual({
      suffix: 'example',
      section: 'UNLISTED',
      registrable: 'example.example',
    });
    vector('example', 'example', null);
  });

  it('wildcard rules: *.ck makes b.ck a suffix, and a.b.ck is registrable', () => {
    vector('ck', 'ck', null);
    vector('test.ck', 'test.ck', null);
    vector('b.test.ck', 'test.ck', 'b.test.ck');
    vector('a.b.test.ck', 'test.ck', 'b.test.ck');
    vector('c.kobe.jp', 'c.kobe.jp', null);
    vector('b.c.kobe.jp', 'c.kobe.jp', 'b.c.kobe.jp');
  });

  it('exception rules prevail over the wildcard: !www.ck and !city.kobe.jp are registrable names', () => {
    vector('www.ck', 'ck', 'www.ck');
    vector('www.www.ck', 'ck', 'www.ck');
    vector('city.kobe.jp', 'kobe.jp', 'city.kobe.jp');
    vector('www.city.kobe.jp', 'kobe.jp', 'city.kobe.jp');
    vector('kobe.jp', 'jp', 'kobe.jp');
    vector('tokyo.jp', 'tokyo.jp', null);
  });

  it('the longest rule prevails (three-label suffixes)', () => {
    vector('pvt.k12.ma.us', 'pvt.k12.ma.us', null);
    vector('school.pvt.k12.ma.us', 'pvt.k12.ma.us', 'school.pvt.k12.ma.us');
    vector('school.k12.ma.us', 'k12.ma.us', 'school.k12.ma.us');
    vector('act.edu.au', 'act.edu.au', null);
  });

  it('tracks the section of the prevailing rule: a PRIVATE rule outranks the ICANN TLD above it', () => {
    expect(lookup('x.blogspot.com')).toEqual({
      suffix: 'blogspot.com',
      section: 'PRIVATE',
      registrable: 'x.blogspot.com',
    });
    expect(lookup('x.example.com').section).toBe('ICANN');
    expect(lookup('a.b.compute.example.net').section).toBe('PRIVATE');
    expect(lookup('a.keep.compute.example.net')).toMatchObject({
      suffix: 'compute.example.net',
      registrable: 'keep.compute.example.net',
      section: 'PRIVATE',
    });
  });
});

describe('[T6-M-C2b][G8] validateAllowlistHost over the list: the false negatives of the embedded approximation (R3)', () => {
  it.each([
    'krakow.pl',
    'waw.pl',
    'mazowsze.pl',
    'milano.it',
    'lombardia.it',
    'lombardy.it',
    'agrar.hu',
    'k12.ma.us',
    'pvt.k12.ma.us',
    'act.edu.au',
  ])('%s is a public suffix', (host) => {
    expect(refusal(host)).toBe('HOST_PUBLIC_SUFFIX');
  });

  it.each(['herokuapp.com', 'web.app', 'firebaseapp.com', 'blogspot.com', 'r2.dev', 'onrender.com'])(
    'the shared hosting suffix %s is refused as itself and every tenant under it is shared hosting',
    (suffix) => {
      expect(refusal(suffix)).toBe('HOST_PUBLIC_SUFFIX');
      expect(refusal(`tenant.${suffix}`)).toBe('HOST_SHARED_HOSTING');
      expect(refusal(`a.tenant.${suffix}`)).toBe('HOST_SHARED_HOSTING');
    },
  );

  it('the ten hard-coded CDN suffixes stay a floor even when the list does not carry them', () => {
    expect(refusal('tenant.workers.dev')).toBe('HOST_SHARED_HOSTING');
    expect(refusal('tenant.vercel.app')).toBe('HOST_SHARED_HOSTING');
    expect(lookup('tenant.workers.dev').section).toBe('UNLISTED');
  });

  it.each(['pw.edu.pl', 'polimi.it', 'elte.hu', 'itu.edu.tr', 'tum.de', 'uni.krakow.pl', 'www.uj.edu.pl'])(
    'CONTROL: the registrable name %s is accepted',
    (host) => {
      expect(validateAllowlistHost(host, OPTIONS)).toEqual({ ok: true, host });
    },
  );

  it('a Unicode name is matched in its ASCII form (the host the step-up hash covers)', () => {
    expect(refusal('xn--p1ai')).toBe('HOST_SINGLE_LABEL');
    expect(refusal('xn--80aswg.xn--p1ai')).toBeUndefined();
    expect(lookup('xn--80aswg.xn--p1ai').suffix).toBe('xn--p1ai');
  });
});

describe('[T6-M-C2b] psl:verify freshness and the generated header', () => {
  const source = {
    sourceUrl: 'https://publicsuffix.org/list/public_suffix_list.dat',
    fetchedAt: '2026-12-11',
    sha256: 'a'.repeat(64),
  };
  it('renders the header (source URL, fetch date, sha256) and the rules, deterministically', () => {
    const text = renderPslData(rules, source);
    expect(text).toContain(`// source: ${source.sourceUrl}`);
    expect(text).toContain('// fetched: 2026-12-11');
    expect(text).toContain(`// sha256: ${source.sha256}`);
    expect(text).toContain('  "!city.kobe.jp",');
    expect(renderPslData(rules, source)).toBe(text);
  });

  it.each<[string, string, 'OK' | 'WARN' | 'FAIL']>([
    ['2026-12-11', '2026-12-11T10:00:00Z', 'OK'],
    ['2026-09-12', '2026-12-11T10:00:00Z', 'OK'],
    ['2026-09-11', '2026-12-11T10:00:00Z', 'WARN'],
    ['2025-12-11', '2026-12-11T10:00:00Z', 'WARN'],
    ['2025-12-10', '2026-12-11T10:00:00Z', 'FAIL'],
    ['2027-01-01', '2026-12-11T10:00:00Z', 'FAIL'],
    ['yesterday', '2026-12-11T10:00:00Z', 'FAIL'],
  ])('fetched %s, checked %s: %s', (fetched, now, level) => {
    expect(pslAgeVerdict(fetched, new Date(now)).level).toBe(level);
  });
});
