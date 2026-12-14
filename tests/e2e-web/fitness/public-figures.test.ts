// R4a c2 H-2: every currency figure on the BUILT public site (all pages, all locales) is either a server price slot (rewritten all or
// nothing from GET /public/price-quote, prerendered from the same recorded quotes) or on the typed non-price allow-list
// (apps/web-public/src/mockup/figures.ts). Needs `pnpm build` for the scan; the controls always run.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIGURE, unclassifiedFigures } from '../../../apps/web-public/src/mockup/figures.ts';

const DIST = join(import.meta.dirname, '../../../apps/web-public/dist/client');
const pages = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? pages(join(dir, entry.name))
      : entry.name.endsWith('.html')
        ? [join(dir, entry.name)]
        : [],
  );

describe('public site: no unclassified price figure (R4a c2 H-2)', () => {
  it.skipIf(!existsSync(join(DIST, 'en/index.html')))(
    'every built page in every locale: figures are server slots or allow-listed',
    () => {
      const files = pages(DIST);
      expect(files.length).toBeGreaterThan(20);
      const offenders: Record<string, string[]> = {};
      for (const file of files) {
        const found = unclassifiedFigures(readFileSync(file, 'utf8'));
        if (found.length > 0) offenders[file] = found;
      }
      expect(offenders).toEqual({});
      // the scanner is not blind: the landing does carry figures (server slots and allow-listed ones) in all three locales
      for (const locale of ['en', 'az', 'ru'])
        expect(
          readFileSync(join(DIST, locale, 'index.html'), 'utf8').match(FIGURE)?.length ?? 0,
        ).toBeGreaterThan(10);
    },
  );

  it('failing controls: a product price outside a slot is caught; inside a slot, or allow-listed, it is not', () => {
    expect(unclassifiedFigures('<span class="match-fee"><span>€95 flat fee</span></span>')).toEqual(['€95']);
    expect(unclassifiedFigures('<p>starting at €49.</p>')).toEqual(['€49.']);
    expect(unclassifiedFigures('<strong>≈ 178 AZN</strong>')).toEqual(['178 AZN']);
    expect(
      unclassifiedFigures('<p data-price-tpl="from {u1}." data-copy-pending="pricing">from €45.</p>'),
    ).toEqual([]);
    expect(unclassifiedFigures('<span data-price="unit:T3" data-copy-pending="pricing">€85</span>')).toEqual(
      [],
    );
    expect(unclassifiedFigures('<h3>No 4,000 AZN retainers</h3>')).toEqual([]);
  });
});
