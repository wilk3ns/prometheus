// ADR-S-T7-21 / R3a HIGH (G5, U-1): the production pay. shell mounts the REAL Stripe Payment Element (test mode) under the pay. production
// CSP, and the page stays cookie- and storage-free on every Prometheus host. Runs only with STRIPE_TEST_PUBLISHABLE_KEY (a pk_test_ key,
// environment only; playwright.stripe.config.ts builds and serves it). The guard runs with vendor profile `stripe`: Stripe origins from the
// edge matrix, the Stripe frame subtree, and exactly one tolerated cookie (`__cf_bm` on `.hcaptcha.com`, <= 3600 s). The order answer is
// given by `page.route` with core's /pay/resolve shape and fictional data; no PaymentIntent is created, nothing is confirmed.
import { test as unguarded, type Request } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { PORT } from '../../support/ports.ts';
import { stripeTestKey } from '../../support/stripe-key.ts';
import { STRIPE_BANNED_HOSTS, judgeCookies, type GuardCookie } from '../../support/vendor-profile.ts';

const KEY = stripeTestKey();
const SKIP =
  'STRIPE_TEST_PUBLISHABLE_KEY is not set to a pk_test_ key (manual e2e-stripe job; required before T8)';
const PAY_HOST = 'pay.prometheusedu.localhost';
const ORIGIN = `http://${PAY_HOST}:${String(PORT.stripePay)}`;
const TOKEN = 's'.repeat(21) + '_' + 'T'.repeat(21);

const ORDER = {
  order_ref: 'PRM-2027-TESTSTRIPE',
  student_full_name: 'Test Student',
  lines: [
    {
      program_id: 'test:bsc-example',
      university_name: 'Example Test University',
      program_name: 'BSc Example Programme',
      source_url: 'https://www.example.org/admissions',
      admission_season: '2027-FALL',
      pricing_tier: 'T2',
      unit_price_eur_cents: 7200,
      discount_eur_cents: 0,
      effective_cash_eur_cents: 7200,
    },
  ],
  totals: {
    list_subtotal_eur_cents: 7200,
    tier1_discount_eur_cents: 0,
    promo_discount_eur_cents: 0,
    swap_credit_used_eur_cents: 0,
    promo_credit_used_eur_cents: 0,
    gross_eur_cents: 7200,
    vat_eur_cents: 0,
    net_eur_cents: 7200,
    approx_azn: 135,
    vat_block_state: 'BETA_BANK_WITHHOLDING_NOTICE',
  },
  priced_sha256: 'e'.repeat(64),
  vat_block_state: 'BETA_BANK_WITHHOLDING_NOTICE',
  requires_guardian: false,
  locale_default: 'en',
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
};

const describeCookie = (c: GuardCookie, now: number): string =>
  `${c.name}@${c.domain} lifetime=${c.expires === -1 ? 'session' : `${String(Math.round(c.expires - now))}s`}`;

test.describe('Stripe Payment Element on pay. (vendor profile stripe)', () => {
  test.use({ vendorProfile: 'stripe' });
  test.skip(KEY === null, SKIP);

  test('mounts under the production CSP with zero cookies on our hosts, no fraud-signals host, no CSP violation', async ({
    page,
    axe,
  }) => {
    const requests: Request[] = [];
    page.on('request', (r) => requests.push(r));
    await page.route(`${ORIGIN}/api/v1/pay/resolve`, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ORDER) }),
    );
    await page.route(`${ORIGIN}/api/v1/telemetry/parent-session`, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
    );

    await page.goto(`${ORIGIN}/pay/#${TOKEN}`);
    expect(page.url()).not.toContain(TOKEN);
    // the real Element: Stripe's card frame renders its number field
    const card = page.frameLocator('iframe[src^="https://js.stripe.com/"][title]').first();
    await expect(card.locator('input[name="number"]')).toBeVisible({ timeout: 30_000 });
    await card.locator('input[name="number"]').fill('4242424242424242');
    await card.locator('input[name="expiry"]').fill('12 / 34');
    await card.locator('input[name="cvc"]').fill('123');
    // let Stripe's frames settle (lazy frames, telemetry beacons) before reading what they left behind
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(3_000);

    const hosts = [...new Set(requests.map((r) => new URL(r.url()).hostname))].sort();
    test.info().annotations.push({ type: 'hosts', description: hosts.join(', ') });
    for (const banned of STRIPE_BANNED_HOSTS) expect(hosts, `no request to ${banned}`).not.toContain(banned);

    const now = Date.now() / 1000;
    const cookies: GuardCookie[] = (await page.context().cookies()).map((c) => ({
      name: c.name,
      domain: c.domain,
      expires: c.expires,
    }));
    for (const c of cookies)
      test.info().annotations.push({ type: 'cookie', description: describeCookie(c, now) });
    expect(cookies.filter((c) => c.domain.replace(/^\./, '').endsWith('prometheusedu.localhost'))).toEqual(
      [],
    );
    expect(cookies.map((c) => c.name)).not.toContain('__stripe_mid');
    expect(cookies.map((c) => c.name)).not.toContain('__stripe_sid');
    expect(judgeCookies('stripe', cookies, { prometheusHosts: [PAY_HOST], nowSeconds: now })).toEqual([]);

    // the money the Element was given is the server's, and the page shows only that
    await expect(page.getByRole('button', { name: /72\.00/ })).toBeVisible();
    await axe(page);
    // the guard then checks: 0 CSP violations, 0 Web Storage / IndexedDB / caches / OPFS on pay. (also after unload), cookies judged as
    // above, every off-origin request inside the Stripe subtree, vendor-frame storage writes reported as `vendor-storage-write`
  });
});

// The CONTROL (unguarded, it is expected to leave a cookie): Stripe.js v3 loaded the default way, WITH advanced fraud signals, on the same
// pay. origin under the same CSP. It shows what `advancedFraudSignals: false` prevents and that judgeCookies catches it.
unguarded.describe('control: default Stripe.js load', () => {
  unguarded.skip(KEY === null, SKIP);

  unguarded(
    'sets __stripe_mid on the pay. host and reaches the fraud-signals host; the judge fails it',
    async ({ page }) => {
      const hosts = new Set<string>();
      page.on('request', (r) => hosts.add(new URL(r.url()).hostname));
      await page.goto(`${ORIGIN}/__guard/storage-probe`);
      await page.addScriptTag({ url: 'https://js.stripe.com/v3/' });
      await page.evaluate((key) => {
        (window as unknown as { Stripe: (k: string) => unknown }).Stripe(key);
      }, KEY ?? '');
      await expect
        .poll(async () => (await page.context().cookies()).map((c) => c.name), { timeout: 30_000 })
        .toContain('__stripe_mid');
      const now = Date.now() / 1000;
      const cookies: GuardCookie[] = (await page.context().cookies()).map((c) => ({
        name: c.name,
        domain: c.domain,
        expires: c.expires,
      }));
      for (const c of cookies)
        unguarded.info().annotations.push({ type: 'control-cookie', description: describeCookie(c, now) });
      unguarded.info().annotations.push({ type: 'control-hosts', description: [...hosts].sort().join(', ') });
      expect(
        judgeCookies('stripe', cookies, { prometheusHosts: [PAY_HOST], nowSeconds: now }).length,
      ).toBeGreaterThan(0);
    },
  );
});
