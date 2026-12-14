import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [ADR-S-T7-23b 2.4 fitness][review F-5] After the contract step (migration 0033) the Founding Beta is one campaign and nothing else: the identifiers of the old hard-coded mechanism exist only in migrations (which create and drop
 * them), in the schema tooling that proves the drop, and in the tests that prove it. `commerce.quote.result_json` is a write-only audit artefact: no production code selects it, so the old `tier1_kind` spelling in stored rows needs no mapper.
 * The campaign CODE `'FOUNDING_BETA'` and its label key `campaign.founding_beta` are data, not identifiers, and stay allowed.
 */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
/** The server-side roots; the web apps join this list once their fallbacks are removed (vanta's tranche). */
const ROOTS = ['apps/core', 'packages/contracts/src', 'packages/config/src', 'packages/db/src', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-probe', 'test-results', '.turbo']);
const FORBIDDEN =
  /founding_beta_applied|foundingBeta\w*|FOUNDING_BETA_(?:PCT|ORDER_LIMIT)|BETA_SEAT_CAP|BLOCKED_BY_FOUNDING_BETA|paidBetaOrdersCount|settledBetaSeats|idx_order_beta_active/;
/** The tooling and tests that PROVE the old representation is gone (they name it to refuse, drop or migrate it). */
const ALLOWED = new Set([
  'scripts/db.mjs',
  'scripts/db-rollback-preflights.mjs',
  'packages/config/test/config.test.ts',
  'apps/core/test/t7-mr-campaign-down.it.ts',
  'apps/core/test/rollback-preflight.it.ts',
  'apps/core/test/pricing-waterfall.test.ts',
  // maps the new spelling to the one the golden file was recorded under (R0, before the refactor), so the parity compares like with like
  'apps/core/test/fixtures/price-parity-normal.ts',
  'apps/core/test/public-quote-campaign.test.ts',
  'apps/core/test/fitness/t7-campaign-identifiers.test.ts',
]);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js|json)$/.test(name)) out.push(p);
  }
  return out;
};
const files = ROOTS.flatMap((r) => walk(join(REPO, r))).map((p) => ({
  path: relative(REPO, p).split(sep).join('/'),
  text: readFileSync(p, 'utf8'),
}));

describe('[ADR-S-T7-23b][R4] the old founding-beta identifiers are gone', () => {
  it('no server file outside the migrations (and the tests and tooling that prove the drop) names the old flag, constant or index', () => {
    expect(files.filter((f) => !ALLOWED.has(f.path) && FORBIDDEN.test(f.text)).map((f) => f.path)).toEqual([]);
  });

  it('CONTROL: the rule sees the real thing (the tooling that proves the drop does name it)', () => {
    expect(FORBIDDEN.test(files.find((f) => f.path === 'scripts/db.mjs')?.text ?? '')).toBe(true);
  });

  it('no production code reads commerce.quote.result_json (it is written once for audit and never mapped)', () => {
    const readers = files
      .filter((f) => f.path.startsWith('apps/core/src/') && /['"`.]result_json['"`]?/.test(f.text))
      .filter((f) => /select\w*\([^)]*result_json|result_json['"][^:]/.test(f.text) || /\.result_json\b/.test(f.text));
    expect(readers.map((f) => f.path)).toEqual([]);
  });
});
