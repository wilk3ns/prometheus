// T8 P14: the landing's pricing band follows the campaign the server applied, in the words of COPY-U1 §8 (`campaign.*`). The three
// `GET /public/price-quote` answers are simulated here with the shapes apps/core returns (this run has no backend); the journey specs read
// the real ones.
import { copyString } from '@prometheus/copy/strings';
import type { Page } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { overflowX } from '../../support/layout.ts';
import { PORT, url } from '../../support/ports.ts';

const SHOTS = process.env['WEB_PUBLIC_SCREENSHOTS'] === '1';
const SALE = {
  code: 'WINTER_27',
  label_key: 'campaign.sale',
  percent: 20,
  ends_at: '2027-02-01T00:00:00.000Z',
  seat_limited: true,
};

/** The three carts the landing asks for on the 45 / 65 / 85 EUR catalogue, with `campaign` (20 %) or the ordinary bundle rule. */
async function answerQuotes(page: Page, campaign: typeof SALE | null): Promise<void> {
  const unit = { T1: 4500, T2: 6500, T3: 8500 };
  await page.route(/\/api\/v1\/public\/price-quote\?/, async (route) => {
    const tiers = (new URL(route.request().url()).searchParams.get('tiers') ?? '').split(
      ',',
    ) as (keyof typeof unit)[];
    const percent = campaign?.percent ?? (tiers.length >= 3 ? 10 : 0);
    const lines = tiers.map((pricing_tier) => ({
      pricing_tier,
      unit_price_eur_cents: unit[pricing_tier],
      effective_cash_eur_cents: (unit[pricing_tier] * (100 - percent)) / 100,
    }));
    const list = lines.reduce((sum, l) => sum + l.unit_price_eur_cents, 0);
    await route.fulfill({
      json: {
        tier1_kind: campaign !== null ? 'CAMPAIGN' : percent === 10 ? 'BUNDLE_10' : 'NONE',
        campaign,
        lines,
        list_subtotal_eur_cents: list,
        tier1_discount_eur_cents: (list * percent) / 100,
        gross_eur_cents: (list * (100 - percent)) / 100,
        approx_azn: 324,
      },
    });
  });
}

for (const locale of ['az', 'ru', 'en'] as const)
  for (const width of [390, 1440] as const)
    test(`a sale campaign (${locale}, ${String(width)} px): the band and the card say what the server applied, in COPY-U1 words`, async ({
      page,
      axe,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await answerQuotes(page, SALE);
      await page.goto(url(PORT.public, `/${locale}/`));
      const band = page.locator('#pricing');
      const fill = (key: 'campaign.sale.headline' | 'campaign.sale.body') =>
        copyString(locale, key).replace('{pct}', '20');
      await expect(band.locator('[data-offer="sub"]')).toHaveText(fill('campaign.sale.headline'));
      await expect(band.locator('[data-offer="c2Title"]')).toHaveText(copyString(locale, 'campaign.sale'));
      const card = band.locator('[data-campaign-card]');
      await card.scrollIntoViewIfNeeded();
      await expect(card.locator('h3')).toHaveText(copyString(locale, 'campaign.sale'));
      await expect(card).toContainText(fill('campaign.sale.body'));
      await expect(card.locator('[data-campaign-limited]')).toHaveText(
        copyString(locale, 'campaign.meta.seat_limited'),
      );
      // the end instant is exclusive: the last valid day is 31 January
      await expect(card).toContainText(locale === 'en' ? '31 Jan 2027' : '31.01.2027');
      // nothing of the prerendered Founding Beta stays, no crossed-out price
      expect(await band.innerText()).not.toMatch(/beta|30\s?%/i);
      expect(await band.locator('s, del, strike').count()).toBe(0);
      await expect(page.locator('#pricingCluster')).toHaveClass(/is-dealt/);
      await page.waitForTimeout(900);
      expect(await overflowX(page)).toBeLessThanOrEqual(0);
      await axe(page);
      if (SHOTS)
        await band.screenshot({ path: `test-results/web-public/sale-${locale}-${String(width)}.png` });
    });

test('no campaign: the mockup Smart Bundle wording, and the campaign card is hidden', async ({ page }) => {
  await answerQuotes(page, null);
  await page.goto(url(PORT.public, '/en/'));
  await expect(page.locator('[data-offer="c2Title"]')).toHaveText('Smart Bundle');
  await expect(page.locator('[data-campaign-card]')).toBeHidden();
});
