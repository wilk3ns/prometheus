// R4a c2 H-2: every currency figure on the BUILT public site (all pages, all locales) is either a server price slot (rewritten all or
// nothing from GET /public/price-quote, prerendered from the same recorded quotes) or on the typed non-price allow-list
// (apps/web-public/src/mockup/figures.ts). Needs `pnpm build` for the scan; the controls always run.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FIGURE,
  REFUND_POLICY_FIGURES,
  recordedFigures,
  unclassifiedFigures as scan,
  type ScanOptions,
} from '../../../apps/web-public/src/mockup/figures.ts';
import { SEED_BETA_QUOTES, priceTexts } from '../../../apps/web-public/src/scripts/prices.ts';

const RECORDED = recordedFigures(priceTexts(SEED_BETA_QUOTES));
const unclassifiedFigures = (html: string, options: Partial<ScanOptions> = {}): string[] =>
  scan(html, { recorded: RECORDED, ...options });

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
  // R4a c3 M-10: in CI the build always precedes this test (ci.yml), so a missing dist FAILS there instead of skipping
  it.skipIf(!existsSync(join(DIST, 'en/index.html')) && process.env['CI'] === undefined)(
    'every built page in every locale: figures are recorded-quote server slots or allow-listed',
    () => {
      expect(existsSync(join(DIST, 'en/index.html')), 'apps/web-public must be built before this scan').toBe(
        true,
      );
      const files = pages(DIST);
      expect(files.length).toBeGreaterThan(20);
      const offenders: Record<string, string[]> = {};
      for (const file of files) {
        // only the wiki's pages may carry structured-data prices (the universities' tuition); none is prerendered today
        const found = unclassifiedFigures(readFileSync(file, 'utf8'), {
          allowJsonLdPrices: /[\\/]wiki[\\/]/.test(file),
          ...(/[\\/]refund-policy[\\/]/.test(file) ? { alsoAllowed: REFUND_POLICY_FIGURES } : {}),
        });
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
    // the refund policy's own two amounts are allowed on that page only
    expect(unclassifiedFigures('<p>under €0.50</p>')).toEqual(['€0.50']);
    expect(unclassifiedFigures('<p>under €0.50</p>', { alsoAllowed: REFUND_POLICY_FIGURES })).toEqual([]);
  });

  it('R4a c3 M-10 controls: a slot is not trusted blindly; other notations, entities and JSON-LD are caught', () => {
    // a slot's content must be a recorded-quote figure: the old list price inside a slot is caught
    expect(unclassifiedFigures('<span data-offer="sub">from €49</span>')).toEqual(['slot:€49']);
    expect(unclassifiedFigures('<span data-price="unit:T1">€45</span>')).toEqual([]);
    expect(unclassifiedFigures('<span data-price="range:T1:T2">€45–€65</span>')).toEqual([]);
    expect(unclassifiedFigures('<span data-price="range:T1:T2">€49–€65</span>')).toEqual(['slot:€49–€65']);
    expect(unclassifiedFigures('<span data-price="bundle:discount">−€64.50</span>')).toEqual([]);
    // a template attribute may carry placeholders only
    expect(
      unclassifiedFigures('<span data-offer="c2R3" data-offer-bundle="from €49 per university">x</span>'),
    ).toEqual(['template:€49']);
    expect(
      unclassifiedFigures(
        '<span data-offer="c2Azn" data-offer-beta="≈{azn} AZN" data-offer-bundle="≈{azn} AZN">x</span>',
      ),
    ).toEqual([]);
    // suffix euro (the ru/az Intl output), word forms, entity-encoded euros, prefix EUR
    expect(unclassifiedFigures('<p>от 49 €</p>')).toEqual(['49 €']);
    expect(unclassifiedFigures('<p>от 49\u00a0€</p>')).toEqual(['49\u00a0€']);
    expect(unclassifiedFigures('<p>всего 49 евро</p>')).toEqual(['49 евро']);
    expect(unclassifiedFigures('<p>cəmi 95 manat</p>')).toEqual(['95 manat']);
    expect(unclassifiedFigures('<p>всего 95 манат</p>')).toEqual(['95 манат']);
    expect(unclassifiedFigures('<p>yalnız 49 avro</p>')).toEqual(['49 avro']);
    expect(unclassifiedFigures('<p>from &euro;49</p>')).toEqual(['€49']);
    expect(unclassifiedFigures('<p>from &#8364;49</p>')).toEqual(['€49']);
    expect(unclassifiedFigures('<p>only EUR 45</p>')).toEqual(['EUR 45']);
    // structured data with a price is an offender outside the wiki
    const ld =
      '<script type="application/ld+json">{"@type":"Offer","price":"45","priceCurrency":"EUR"}</script>';
    expect(unclassifiedFigures(ld)).toEqual(['json-ld:priceCurrency']);
    expect(unclassifiedFigures(ld, { allowJsonLdPrices: true })).toEqual([]);
    expect(unclassifiedFigures('<script type="application/ld+json">{"@type":"WebSite"}</script>')).toEqual(
      [],
    );
  });
});
