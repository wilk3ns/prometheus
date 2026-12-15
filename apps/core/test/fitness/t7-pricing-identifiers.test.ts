import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [T7 M-P][ADR-S-T7-23 BUILDER fitness] the price of a catalogue is read from `commerce.price_set` (the list in force, or the list an order is pinned to), never from the frozen seed table `commerce.catalog_price`:
 * the name appears only in migrations (which create and seed it), in the generated schema artefacts, and in the tests that PROVE the table is frozen. A second reader would price from a list that no longer moves.
 */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const ROOTS = ['apps', 'packages', 'scripts', 'tests'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-probe', 'test-results', '.turbo', '.astro']);
/** Where the name may stay: the generated artefacts of the schema, and the tests that prove the freeze. */
const ALLOWED = new Set([
  'packages/db/src/generated/db.ts',
  'apps/core/test/t7-mp-price-sets.it.ts',
  'apps/core/test/t7-mp-down.it.ts',
  'apps/core/test/fitness/t7-pricing-identifiers.test.ts',
]);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js|sql|json|snap)$/.test(name)) out.push(p);
  }
  return out;
};

describe('[T7-M-P][ADR-23] pricing identifiers', () => {
  it('no file outside the migrations (and the freeze tests) names commerce.catalog_price', () => {
    const offenders = ROOTS.flatMap((r) => walk(join(REPO, r)))
      .map((f) => relative(REPO, f).split(sep).join('/'))
      .filter((f) => !ALLOWED.has(f) && !f.startsWith('db/migrations/'))
      .filter((f) => readFileSync(join(REPO, f), 'utf8').includes('commerce.catalog_price'));
    expect(offenders).toEqual([]);
  });

  it("the swap origin is re-priced from the list its ORIGIN order was pinned to (finding F4), not from today's", () => {
    const src = readFileSync(join(REPO, 'apps/core/src/modules/commerce/infra/swap-origin.ts'), 'utf8');
    expect(src).toContain('loadPriceListOfSet(ex, origin.price_set_id)');
    expect(src).not.toMatch(/loadActivePriceList|loadPrices\(/);
  });
});
