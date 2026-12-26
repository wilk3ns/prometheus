import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [review F-5][ADR-S-T7-23b 2.1] Architecture fitness: the waterfall no longer re-checks the catalogue, the seats or the kill switch, so the terms it is handed must come from `resolveCampaign`
 * (`domain/campaign.ts`) and from nowhere else. No production file builds `{ id, pct }` terms by hand, and none calls `resolveCampaign` outside its three callers.
 */
const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const OWNER = 'modules/commerce/domain/campaign.ts';
const CALLERS = new Set([
  'modules/commerce/domain/cart-pricing.ts',
  'modules/commerce/app/public-quote-service.ts',
  // decides only whether order-create takes the campaign lock; never prices
  'modules/commerce/infra/campaign-seats.ts',
]);

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}
const files = sources(SRC).map((p) => ({
  path: relative(SRC, p).split('\\').join('/'),
  text: readFileSync(p, 'utf8'),
}));

describe('[review F-5] one producer of campaign terms', () => {
  it('no production file but the resolver builds campaign terms (an id with a pct) by hand', () => {
    const hand = /\bcampaign\s*:\s*\{\s*id\b|\bpct\s*:\s*active\.pct\b/;
    expect(files.filter((f) => f.path !== OWNER && hand.test(f.text)).map((f) => f.path)).toEqual([]);
    expect(hand.test(files.find((f) => f.path === OWNER)?.text ?? '')).toBe(true); // the control: the rule sees the real producer
  });

  it('only the margin proof asks for terms that price no order (proofCampaignTerms)', () => {
    const using = files
      .filter((f) => f.path !== OWNER && /\bproofCampaignTerms\b/.test(f.text))
      .map((f) => f.path);
    expect(using).toEqual(['modules/commerce/domain/campaign-policy.ts']);
  });

  it('only the cart assembly, the public quote and the order-create seat lock call resolveCampaign', () => {
    const using = files
      .filter((f) => f.path !== OWNER && /\bresolveCampaign\s*\(/.test(f.text))
      .map((f) => f.path);
    expect(new Set(using)).toEqual(CALLERS);
  });
});
