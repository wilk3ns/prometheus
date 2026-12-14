// T7 M-A1R fitness (founder directive 2026-12-14 + ADR-S-T7-22):
//   1. every colour in the ported mockup stylesheet equals a brand/tokens.css value (a translucent rgba() of a token colour counts as that
//      token); the ones that do not are exactly the reported OFF_TOKEN list, so a new raw colour fails here until it is listed back;
//   2. with PROMETHEUS_VAULT_DIR: the sheet IS the vault stylesheet minus the modal block, rule for rule (both prettier-formatted);
//   3. nothing on the apex links the bare `/` (the localized-entry redirect is for typed URLs only; every internal link names its locale).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { format, resolveConfig } from 'prettier';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');
const SHEET = join(ROOT, 'apps/web-public/src/mockup/landing.css');
const TOKENS = join(ROOT, 'packages/ui-tokens/src/vendor/tokens.css');
const PUBLIC_SRC = join(ROOT, 'apps/web-public/src');
const APEX_DIST = join(ROOT, 'apps/web-public/dist/client');
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
/** The mockup stylesheet's preview/sign-in modal block (1-based lines), the one part not ported. */
const MODAL_LINES = [3363, 4445] as const;
const ADAPTATIONS =
  '/* ==========================================================================\n   PORT ADAPTATIONS';

/** The mockup's colours that are not a brand token (reported to design in the M-A1R hand-back; kept because the design is binding). */
const OFF_TOKEN = [
  '#24334C',
  '#2C2420',
  '#6EE7B7',
  '#CFC7BC',
  '#FCA5A5',
  '#FFD7B8',
  'rgb(0, 0, 0)',
  'rgb(110, 231, 183)',
  'rgb(14, 23, 38)',
  'rgb(24, 19, 17)',
  'rgb(252, 165, 165)',
];

const hex = (r: number, g: number, b: number): string =>
  `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`.toUpperCase();

/** Every colour literal in `css` as [normalised #RRGGBB, how it is reported]. Comments are skipped. */
function colours(css: string): [string, string][] {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: [string, string][] = [];
  for (const [, value] of code.matchAll(/#([0-9a-f]{3}|[0-9a-f]{6})\b/gi)) {
    const full = (value ?? '').length === 3 ? [...(value ?? '')].map((c) => c + c).join('') : (value ?? '');
    out.push([`#${full.toUpperCase()}`, `#${full.toUpperCase()}`]);
  }
  for (const [, r, g, b] of code.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/gi)) {
    const [rn, gn, bn] = [Number(r), Number(g), Number(b)];
    out.push([hex(rn, gn, bn), `rgb(${String(rn)}, ${String(gn)}, ${String(bn)})`]);
  }
  return out;
}

const htmlFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? htmlFiles(join(dir, entry.name))
      : entry.name.endsWith('.html')
        ? [join(dir, entry.name)]
        : [],
  );

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(dir, entry.name))
      : /\.(astro|tsx?)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  );

/** `href="/"` (or `/` with a query or fragment) in markup, and the JSX/Astro expression forms. */
const BARE_ROOT_HREF = /href=(?:"\/(?:[?#][^"]*)?"|'\/(?:[?#][^']*)?'|\{\s*['"`]\/['"`]\s*\})/;

describe('ported mockup stylesheet: colours are brand tokens', () => {
  const tokens = new Set(colours(readFileSync(TOKENS, 'utf8')).map(([value]) => value));
  const found = colours(readFileSync(SHEET, 'utf8'));

  it('finds the mockup palette (the parser is not blind)', () => {
    expect(found.length).toBeGreaterThan(150);
    expect(found.map(([value]) => value)).toContain('#C94408');
  });

  it.skipIf(VAULT === undefined)(
    'is the vault stylesheet minus the modal block, rule for rule (needs PROMETHEUS_VAULT_DIR)',
    async () => {
      const vault = execFileSync('git', ['-C', VAULT ?? '', 'show', '48798e0:mockup/styles.css'], {
        encoding: 'utf8',
      }).split('\n');
      expect(vault[MODAL_LINES[0] - 1]).toMatch(/^\/\* =+$/);
      expect(vault[MODAL_LINES[0]]).toContain('SHARED MODAL BASE');
      expect(vault[MODAL_LINES[1]]).toMatch(/^\/\* =+$/);
      expect(vault[MODAL_LINES[1] + 1]).toContain('RESPONSIVE BREAKPOINTS');
      const ported = [...vault.slice(0, MODAL_LINES[0] - 1), ...vault.slice(MODAL_LINES[1])].join('\n');
      const expected = await format(ported, { ...(await resolveConfig(SHEET)), filepath: SHEET });
      const sheet = readFileSync(SHEET, 'utf8');
      const body = sheet.slice(sheet.indexOf('*/') + 2, sheet.indexOf(ADAPTATIONS)).trim();
      expect(body).toBe(expected.trim());
    },
  );

  it('every colour equals a brand/tokens.css value, except the reported off-token list', () => {
    const off = [
      ...new Set(found.filter(([value]) => !tokens.has(value)).map(([, reported]) => reported)),
    ].sort();
    expect(off).toEqual(OFF_TOKEN);
  });
});

// T7 M-A3R: the pay. sheet and text, the same proof as the landing's (no block of pay.css is left out)
// R3b N-2: pages.css (the DERIVED legal/mailbox sheet) sits in the stylelint-exempt mockup/ path, so the same colour gate covers it, with
// NO off-token allowance, plus named colours (which `colours` cannot see)
const PAGES_SHEET = join(ROOT, 'apps/web-public/src/mockup/pages.css');
const NAMED_COLOUR =
  /:\s*[^;{}]*\b(white|black|red|green|blue|gray|grey|orange|yellow|purple|pink|brown|silver|navy|teal|maroon)\b(?![-\w])/i;

describe('derived pages.css: colours are brand tokens', () => {
  const tokens = new Set(colours(readFileSync(TOKENS, 'utf8')).map(([value]) => value));
  const css = readFileSync(PAGES_SHEET, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  it('has no colour literal outside the brand tokens and no named colour', () => {
    expect(colours(css).filter(([value]) => !tokens.has(value))).toEqual([]);
    expect(css.split('\n').filter((line) => NAMED_COLOUR.test(line))).toEqual([]);
  });

  it('failing control: a raw colour and a named colour are both caught', () => {
    expect(colours('a{color:#123456}').filter(([value]) => !tokens.has(value))).toHaveLength(1);
    expect(NAMED_COLOUR.test('a { color: white; }')).toBe(true);
    expect(NAMED_COLOUR.test('a { white-space: normal; }')).toBe(false);
  });
});

const PAY_SHEET = join(ROOT, 'apps/web-public/src/mockup/pay.css');
/** pay.css colours that are not a brand token (reported in the M-A3R hand-back; kept because the design is binding). */
const PAY_OFF_TOKEN = ['#111111', '#A7F3D0', '#CEC6BA', '#FDE68A'];

describe('ported pay. stylesheet and text', () => {
  const tokens = new Set(colours(readFileSync(TOKENS, 'utf8')).map(([value]) => value));
  const found = colours(readFileSync(PAY_SHEET, 'utf8'));

  it('finds the mockup palette (the parser is not blind)', () => {
    expect(found.length).toBeGreaterThan(10);
    expect(found.map(([value]) => value)).toContain('#FDE68A');
  });

  it('every colour equals a brand/tokens.css value, except the reported off-token list', () => {
    const off = [
      ...new Set(found.filter(([value]) => !tokens.has(value)).map(([, reported]) => reported)),
    ].sort();
    expect(off).toEqual(PAY_OFF_TOKEN);
  });

  it.skipIf(VAULT === undefined)(
    'is the vault mockup/pay.css rule for rule (needs PROMETHEUS_VAULT_DIR)',
    async () => {
      const vault = execFileSync('git', ['-C', VAULT ?? '', 'show', '48798e0:mockup/pay.css'], {
        encoding: 'utf8',
      });
      const expected = await format(vault, { ...(await resolveConfig(PAY_SHEET)), filepath: PAY_SHEET });
      const sheet = readFileSync(PAY_SHEET, 'utf8');
      const body = sheet.slice(sheet.indexOf('*/') + 2, sheet.indexOf(ADAPTATIONS)).trim();
      expect(body).toBe(expected.trim());
    },
  );

  it.skipIf(VAULT === undefined)(
    'mockup/pay-copy.ts holds the vault mockup/pay.js text byte for byte (needs PROMETHEUS_VAULT_DIR)',
    async () => {
      const source = execFileSync('git', ['-C', VAULT ?? '', 'show', '48798e0:mockup/pay.js'], {
        encoding: 'utf8',
      });
      const start = source.indexOf('const COPY = {');
      const end = source.indexOf('/* ====', start);
      // the mockup's dictionary is a plain object literal of strings and arrow functions (read from the pinned vault commit)
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const read = new Function(`${source.slice(start, end)}; return COPY;`) as () => Record<
        string,
        Record<string, unknown>
      >;
      const copy = read();
      const { MOCKUP_PAY, MOCKUP_PAY_KEYS } = await import('../../../apps/web-public/src/mockup/pay-copy.ts');
      for (const locale of ['az', 'ru', 'en'] as const) {
        for (const key of MOCKUP_PAY_KEYS)
          expect(MOCKUP_PAY[locale][key], `${locale}.${key}`).toBe(copy[locale]?.[key]);
        const discount = copy[locale]?.['discount'] as (pct: number) => string;
        expect(`${MOCKUP_PAY[locale].discount} (-10%)`).toBe(discount(10));
      }
    },
  );
});

describe('ADR-S-T7-22 (d): no internal link to the bare `/`', () => {
  it('no web-public source writes href="/"', () => {
    const offenders = sourceFiles(PUBLIC_SRC)
      .filter((file) => BARE_ROOT_HREF.test(readFileSync(file, 'utf8')))
      .map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });

  it.skipIf(!existsSync(APEX_DIST))('no page of the apex build links href="/" (needs `pnpm build`)', () => {
    const files = htmlFiles(APEX_DIST);
    expect(files.length).toBeGreaterThan(20);
    const offenders = files
      .filter((file) => BARE_ROOT_HREF.test(readFileSync(file, 'utf8')))
      .map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });

  it('the detector catches every form (failing control)', () => {
    for (const bad of [
      '<a href="/">',
      "<a href='/'>",
      '<a href="/?lang=ru">',
      '<a href="/#faq">',
      "href={'/'}",
    ])
      expect(BARE_ROOT_HREF.test(bad), bad).toBe(true);
    for (const good of [
      '<a href="/az/">',
      '<a href="#faq">',
      '<a href="/ru/terms/">',
      '<link href="/_astro/x.css">',
    ])
      expect(BARE_ROOT_HREF.test(good), good).toBe(false);
  });
});

// T7 M-B1: the student portal's ported sheets and text (apps/web-app/src/mockup), the same proofs as the landing's and pay.'s
const APP_MOCKUP = join(ROOT, 'apps/web-app/src/mockup');
/** dashboard.css colours that are not a brand token (reported in the M-B1 hand-back; kept because the design is binding). */
const DASHBOARD_OFF_TOKEN = [
  '#111111',
  '#2C2926',
  '#36415C',
  '#6EE7B7',
  '#A7F3D0',
  '#C7BEB2',
  '#CEC6BA',
  '#D6CFC5',
  '#FDE68A',
  '#FECACA',
];
/** signin.css (the landing modal block) colours that are not a brand token. */
const SIGNIN_OFF_TOKEN = ['#282421', '#2C2420', '#34D399', '#D9D2C7', 'rgb(52, 211, 153)'];
const vaultFile = (file: string): string =>
  execFileSync('git', ['-C', VAULT ?? '', 'show', `48798e0:mockup/${file}`], { encoding: 'utf8' });
/** The part of a ported sheet between its PORT header comment and its PORT ADAPTATIONS block. */
const portedBody = (sheet: string): string => {
  const end = sheet.indexOf(ADAPTATIONS);
  expect(end, 'a PORT ADAPTATIONS block').toBeGreaterThan(0);
  return sheet.slice(sheet.indexOf('*/') + 2, end).trim();
};

describe('web-app: ported portal sheets and text (T7 M-B1)', () => {
  const tokens = new Set(colours(readFileSync(TOKENS, 'utf8')).map(([value]) => value));
  const offToken = (file: string): string[] =>
    [
      ...new Set(
        colours(readFileSync(join(APP_MOCKUP, file), 'utf8'))
          .filter(([value]) => !tokens.has(value))
          .map(([, reported]) => reported),
      ),
    ].sort();

  it('every colour is a brand token except the reported off-token lists', () => {
    expect(colours(readFileSync(join(APP_MOCKUP, 'dashboard.css'), 'utf8')).length).toBeGreaterThan(30);
    expect(offToken('dashboard.css')).toEqual(DASHBOARD_OFF_TOKEN);
    expect(offToken('signin.css')).toEqual(SIGNIN_OFF_TOKEN);
  });

  it.skipIf(VAULT === undefined)(
    'dashboard.css is the vault mockup/dashboard.css rule for rule',
    async () => {
      const sheetPath = join(APP_MOCKUP, 'dashboard.css');
      const expected = await format(vaultFile('dashboard.css'), {
        ...(await resolveConfig(sheetPath)),
        filepath: sheetPath,
      });
      expect(portedBody(readFileSync(sheetPath, 'utf8'))).toBe(expected.trim());
    },
  );

  it.skipIf(VAULT === undefined)(
    'signin.css is the documented assembly of vault mockup/styles.css inside @scope (.pm-page)',
    async () => {
      const lines = vaultFile('styles.css').split('\n');
      const range = (a: number, b: number): string => lines.slice(a - 1, b).join('\n');
      // the anchors the line numbers rely on (a vault edit that moves them fails here, not silently)
      expect(lines[5]).toBe(':root {');
      expect(lines[3365]).toBe('.modal-backdrop {');
      expect(lines[3382]).toBe('.modal-card {');
      expect(lines[3311]).toBe('.icon-close {');
      expect(lines[210]).toBe('/* Shared Buttons */');
      expect(lines[265]).toBe('}');
      const root = range(6, 54).replace(/^:root \{/, ':scope {');
      const body = [root, range(78, 113), range(211, 266), range(3312, 3326), range(3383, 4445)].join('\n\n');
      const sheetPath = join(APP_MOCKUP, 'signin.css');
      const expected = await format(`@scope (.pm-page) {\n${body}\n}\n`, {
        ...(await resolveConfig(sheetPath)),
        filepath: sheetPath,
      });
      expect(portedBody(readFileSync(sheetPath, 'utf8'))).toBe(expected.trim());
    },
  );

  it.skipIf(VAULT === undefined)(
    "the portal and sign-in text is the mockups' own, byte for byte",
    async () => {
      const dictionary = (file: string, end: (source: string, start: number) => number) => {
        const source = vaultFile(file);
        const start = source.indexOf('const COPY = {');
        // the mockup's dictionary is a plain object literal of strings and arrow functions (read from the pinned vault commit)
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const read = new Function(`${source.slice(start, end(source, start))}; return COPY;`) as () => Record<
          string,
          Record<string, unknown>
        >;
        return read();
      };
      const dashboard = dictionary('dashboard.js', (s, start) => s.indexOf('/* ====', start));
      const landing = dictionary('app.js', (s, start) => s.indexOf('\n  };', start) + 5);
      const at = (value: unknown, path: string): unknown =>
        path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], value);
      const { MOCKUP_DASHBOARD, MOCKUP_DASHBOARD_KEYS } =
        await import('../../../apps/web-app/src/mockup/dashboard-copy.ts');
      const { MOCKUP_SIGNIN, MOCKUP_SIGNIN_KEYS } =
        await import('../../../apps/web-app/src/mockup/signin-copy.ts');
      for (const locale of ['az', 'ru', 'en'] as const) {
        for (const key of MOCKUP_DASHBOARD_KEYS)
          expect(MOCKUP_DASHBOARD[locale][key], `${locale}.${key}`).toBe(at(dashboard[locale], key));
        for (const key of MOCKUP_SIGNIN_KEYS)
          expect(MOCKUP_SIGNIN[locale][key], `${locale}.modal.${key}`).toBe(
            at(landing[locale], `modal.${key}`),
          );
      }
    },
  );

  it.skipIf(VAULT === undefined)('the wordmark path is the one mockup/dashboard.html draws', async () => {
    const { WORDMARK_PATH } = await import('../../../apps/web-app/src/mockup/wordmark.ts');
    expect(vaultFile('dashboard.html')).toContain(`class="wordmark-letters-dark" d="${WORDMARK_PATH}"`);
  });
});

describe('web-app: Profile Gate country lists (T7 M-B1)', () => {
  it('the client EU-27 list equals packages/kernel EU27_ISO2; the ISO list holds all 249 assigned codes', async () => {
    const { EU27, ISO_3166_ALPHA2, isEu27 } = await import('../../../apps/web-app/src/gate/countries.ts');
    const { EU27_ISO2 } = await import('../../../packages/kernel/src/eu27.ts');
    expect([...EU27].sort()).toEqual([...EU27_ISO2].sort());
    expect(new Set(ISO_3166_ALPHA2).size).toBe(249);
    for (const code of EU27_ISO2) expect(ISO_3166_ALPHA2).toContain(code);
    expect(isEu27('DE')).toBe(true);
    expect(isEu27('AZ')).toBe(false);
  });
});

// T7 M-B2: the Stage 1 intake page's ported sheet (mockup/call.css) and text (mockup/call-copy.ts), the same proofs as the portal's
/** call.css colours that are not a brand token (reported in the M-B2 hand-back; kept because the design is binding). */
const CALL_OFF_TOKEN = [
  '#6EE7B7',
  '#F87171',
  '#FCA5A5',
  'rgb(0, 0, 0)',
  'rgb(110, 231, 183)',
  'rgb(248, 113, 113)',
];

/**
 * The documented assembly of vault mockup/call.css (its PORT header): `^body` selectors -> `:scope`, the four backdrop-filter lines
 * removed (ENG-T7 1.1), the whole inside `@scope (.pm-call)`. Exported shape for the failing control below.
 */
const callAssembly = (vault: string): string =>
  `@scope (.pm-call) {\n${vault
    .split('\n')
    .filter((line) => !/backdrop-filter/.test(line))
    .map((line) => line.replace(/^body/, ':scope'))
    .join('\n')}\n}\n`;

describe('web-app: ported intake sheet and text (T7 M-B2)', () => {
  const tokens = new Set(colours(readFileSync(TOKENS, 'utf8')).map(([value]) => value));
  const sheetPath = join(APP_MOCKUP, 'call.css');

  it('every colour is a brand token except the reported off-token list; no backdrop-filter survives', () => {
    const sheet = readFileSync(sheetPath, 'utf8');
    const found = colours(sheet);
    expect(found.length).toBeGreaterThan(60);
    expect(
      [...new Set(found.filter(([value]) => !tokens.has(value)).map(([, reported]) => reported))].sort(),
    ).toEqual(CALL_OFF_TOKEN);
    expect(sheet.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/backdrop-filter/);
  });

  it('the assembly only renames body and drops backdrop-filter (failing control: a changed value is visible)', () => {
    const sample =
      'body {\n  margin: 0;\n}\n\nbody[data-phase="live"] .x {\n  backdrop-filter: blur(1px);\n  color: red;\n}\n';
    expect(callAssembly(sample)).toBe(
      '@scope (.pm-call) {\nbody {\n  margin: 0;\n}\n\nbody[data-phase="live"] .x {\n  color: red;\n}\n\n}\n'.replace(
        /\nbody/g,
        '\n:scope',
      ),
    );
    expect(callAssembly('.check-body { padding: 0; }')).toContain('.check-body');
  });

  it.skipIf(VAULT === undefined)(
    'call.css is the documented assembly of vault mockup/call.css, rule for rule',
    async () => {
      const expected = await format(callAssembly(vaultFile('call.css')), {
        ...(await resolveConfig(sheetPath)),
        filepath: sheetPath,
      });
      expect(portedBody(readFileSync(sheetPath, 'utf8'))).toBe(expected.trim());
    },
  );

  it.skipIf(VAULT === undefined)(
    "the intake text is the mockup's own, byte for byte; no WhatsApp line ported",
    async () => {
      const source = vaultFile('call.js');
      const start = source.indexOf('const COPY = {');
      // the mockup's dictionary is a plain object literal (read from the pinned vault commit)
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const read = new Function(
        `${source.slice(start, source.indexOf('/* ====', start))}; return COPY;`,
      ) as () => Record<string, Record<string, unknown>>;
      const copy = read();
      const at = (value: unknown, path: string): unknown =>
        path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], value);
      const { MOCKUP_CALL, MOCKUP_CALL_KEYS } = await import('../../../apps/web-app/src/mockup/call-copy.ts');
      expect(MOCKUP_CALL_KEYS.length).toBeGreaterThan(90);
      for (const locale of ['az', 'ru', 'en'] as const)
        for (const key of MOCKUP_CALL_KEYS) {
          expect(MOCKUP_CALL[locale][key], `${locale}.${key}`).toBe(at(copy[locale], key));
          expect(MOCKUP_CALL[locale][key], `${locale}.${key}`).not.toMatch(/whatsapp/i);
        }
    },
  );
});

// T7 M-C1: the back-office's ported sheet (vault mockup/intelligence.css minus the customer Lab blocks, vault lines 2420-3468)
const OPS_SHEET = join(ROOT, 'apps/web-ops/src/mockup/intelligence.css');
/** The intelligence sheet's Lab blocks (1-based, inclusive): the only part not ported. */
const OPS_LAB_LINES = [2420, 3468] as const;
/** intelligence.css colours that are not a brand token (reported in the M-C1 hand-back; kept because the design is binding). */
const OPS_OFF_TOKEN = ['#6EE7B7'];

describe('web-ops: ported intelligence sheet (T7 M-C1)', () => {
  const tokens = new Set(colours(readFileSync(TOKENS, 'utf8')).map(([value]) => value));
  const found = colours(readFileSync(OPS_SHEET, 'utf8'));

  it('finds the mockup palette (the parser is not blind)', () => {
    expect(found.length).toBeGreaterThan(30);
    expect(found.map(([value]) => value)).toContain('#C94408');
  });

  it('every colour equals a brand/tokens.css value, except the reported off-token list', () => {
    const off = [
      ...new Set(found.filter(([value]) => !tokens.has(value)).map(([, reported]) => reported)),
    ].sort();
    expect(off).toEqual(OPS_OFF_TOKEN);
  });

  it.skipIf(VAULT === undefined)(
    'is the vault mockup/intelligence.css minus the Lab blocks, rule for rule (needs PROMETHEUS_VAULT_DIR)',
    async () => {
      const vault = vaultFile('intelligence.css').split('\n');
      expect(vault[OPS_LAB_LINES[0] - 1]).toMatch(/^\/\* =+$/);
      expect(vault[OPS_LAB_LINES[0]]).toContain('MODE 2 — CUSTOMER <FeedbackWhisper /> LAB');
      expect(vault[OPS_LAB_LINES[1]]).toMatch(/^\/\* =+$/);
      expect(vault[OPS_LAB_LINES[1] + 1]).toContain('TOAST STACK');
      const ported = [...vault.slice(0, OPS_LAB_LINES[0] - 1), ...vault.slice(OPS_LAB_LINES[1])].join('\n');
      const expected = await format(ported, { ...(await resolveConfig(OPS_SHEET)), filepath: OPS_SHEET });
      expect(portedBody(readFileSync(OPS_SHEET, 'utf8'))).toBe(expected.trim());
    },
  );

  it.skipIf(VAULT === undefined)('the wordmark path is the one mockup/intelligence.html draws', async () => {
    const { WORDMARK_PATH } = await import('../../../apps/web-ops/src/mockup/wordmark.ts');
    expect(vaultFile('intelligence.html')).toContain(`<path d="${WORDMARK_PATH}" fill="#161412"/>`);
  });
});
