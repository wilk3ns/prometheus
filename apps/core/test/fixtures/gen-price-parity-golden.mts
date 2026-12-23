// Generator of the price-parity golden (ADR-S-T7-23b R0). Run ONLY against the PRE-campaign pricing code (priceCart with the Founding Beta constants; at that commit `priceCart` takes `foundingBetaEnabled` and `paidBetaOrdersCount` where this file passes `campaign`): its output
// (price-parity-golden.json, header `generated_from_commit`) is what `price-parity.test.ts` compares the campaign-driven waterfall against. A change that is meant to
// alter a price must change the golden in its own reviewed commit. Not part of any suite.
//   GENERATED_FROM_COMMIT=$(git rev-parse HEAD) node --conditions=@prometheus/source --import tsx apps/core/test/fixtures/gen-price-parity-golden.mts
import { writeFileSync } from 'node:fs';
import { resolveCampaign } from '../../src/modules/commerce/domain/campaign.js';
import { FOUNDING_BETA_SEED } from './campaign-seed.js';
import { priceCart, pricedView } from '../../src/modules/commerce/domain/pricing.js';
import { parityForm } from './price-parity-normal.js';
import { PRICES, SCENARIOS, cartMultisets } from './price-parity-scenarios.js';

const rows: string[] = [];
for (const s of SCENARIOS) {
  for (const ts of cartMultisets(s.singles)) {
    const r = priceCart({
      catalog: s.catalog,
      prices: PRICES[s.catalog],
      lines: ts.map((tier, i) => ({ programId: `p${i}`, admissionSeason: '2027-FALL', tier })),
      applicantId: 'a',
      isAddOn: s.isAddOn,
      campaign: resolveCampaign(FOUNDING_BETA_SEED, {
        catalog: s.catalog,
        isAddOn: s.isAddOn,
        orderKind: 'CART',
        campaignsEnabled: s.campaignEnabled,
        seatsTaken: s.paidSeats,
        buyerMayHoldSeat: true,
      }),
      promo: s.promo
        ? { code: 'PEER-X', kind: 'PEER_REFERRAL', active: true, ownerApplicantId: null }
        : undefined,
      promoUnknown: false,
      credits: s.credits,
      tax: {
        jurisdiction: s.jurisdiction,
        azVatRegime: s.catalog === 'BETA_PRE_VAT' ? 'PRE_STS_BETA' : 'POST_STS_INCLUSIVE',
        vatTin: {},
      },
    });
    const form = parityForm(
      r.ok
        ? { view: pricedView(r.priced), approxAzn: r.priced.totals.approxAzn.toString() }
        : { error: r.error },
    );
    rows.push(JSON.stringify({ scenario: s.name, tiers: ts.join(','), ...form }));
  }
}
const commit = process.env['GENERATED_FROM_COMMIT'];
if (commit === undefined || !/^[0-9a-f]{40}$/.test(commit))
  throw new Error('set GENERATED_FROM_COMMIT to the 40-hex commit whose pricing code generates this');
writeFileSync(
  new URL('./price-parity-golden.json', import.meta.url),
  `{"generated_from_commit":"${commit}","generator":"gen-price-parity-golden.mts","rows":[\n${rows.join(',\n')}\n]}\n`,
);
console.log(rows.length);
