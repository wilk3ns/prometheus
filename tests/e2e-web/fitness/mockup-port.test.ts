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
