// The student checkout as the journeys walk it (T7 M-B3; shared since T8 P12): a matched applicant from the real seed, the Mailpit sign-in,
// the shortlist on the matches view, the ledger against the server's quote, the local card stand-in.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Page, Response } from '@playwright/test';
import { originUrl } from './edge.ts';
import { expect } from './guard.ts';

export type Locale = 'az' | 'ru' | 'en';
const ROOT = join(import.meta.dirname, '../../..');
const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
export const SERVICE_SCOPE = '#checkout-checkout-waiver-service_scope';
export const IMMEDIATE = '#checkout-checkout-waiver-immediate_delivery';
/** The mockup's own button words (apps/web-app/src/mockup/dashboard-copy.ts, byte-checked against the vault). */
const CONTINUE = { en: 'Continue to Checkout', az: 'Ödənişə keç', ru: 'Перейти к оплате' } as const;

export const app = (path: string): string => originUrl('app', path);

/** The journey student (scripts/edge/seed.ts: e-mail OTP sign-up, Profile Gate, signed voice intake), with the applicant id it printed. */
export function seedStudentWithId(): { readonly email: string; readonly applicantId: string } {
  const email = `checkout.${randomUUID().slice(0, 12)}@example.test`;
  const out = execFileSync(
    process.execPath,
    [
      'scripts/with-local-env.mjs',
      'node',
      '--conditions=@prometheus/source',
      '--import',
      'tsx',
      'scripts/edge/seed.ts',
      '--email',
      email,
    ],
    { cwd: ROOT, stdio: 'pipe', env: process.env, encoding: 'utf8' },
  );
  const line = out
    .trim()
    .split('\n')
    .reverse()
    .find((l) => l.trim().startsWith('{'));
  const applicantId = (JSON.parse(line ?? '{}') as { applicant_id?: string }).applicant_id ?? '';
  expect(applicantId, 'the seed names its applicant').toMatch(/^[0-9a-f-]{36}$/);
  return { email, applicantId };
}

async function otpFor(email: string, after: number): Promise<string> {
  for (let i = 0; i < 100; i += 1) {
    const found = (await (
      await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)
    ).json()) as { messages: { Subject: string; Created: string }[] };
    const otp = found.messages
      .filter((m) => Date.parse(m.Created) >= after)
      .map((m) => /(\d{6})/.exec(m.Subject)?.[1])
      .find((x) => x !== undefined);
    if (otp !== undefined) return otp;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`no sign-in code for ${email} in Mailpit`);
}

export async function signIn(page: Page, email: string, locale: Locale): Promise<void> {
  const after = Date.now() - 1000;
  await page.goto(app(`/sign-in?lang=${locale}`));
  await page.locator('#signInEmail').fill(email);
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('#signInCode')).toBeVisible();
  await page.locator('#signInCode').fill(await otpFor(email, after));
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('.match-card').first()).toBeVisible({ timeout: 15_000 });
  const narrow = (page.viewportSize()?.width ?? 1440) <= 820;
  if (narrow) await page.locator('.mobile-topbar .icon-btn-dark').click();
  await page.locator(`.rail-lang-btn[lang="${locale}"]`).click();
  if (narrow) await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

export const quoteAnswer = (page: Page): Promise<Response> =>
  page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/cart/quote');

/** Shortlists the first `n` cards (n >= 2; the one-program cart in between is the server's 422, declared), then opens the checkout. */
export async function toCheckout(
  page: Page,
  locale: Locale,
  n: number,
  expectHttpError: (status: number, target: string) => void,
): Promise<void> {
  expectHttpError(422, '/api/v1/cart/quote');
  for (let i = 0; i < n; i += 1) {
    const answered = quoteAnswer(page);
    const button = page.locator('.match-card').nth(i).locator('.shortlist-btn');
    await button.focus();
    await page.keyboard.press('Enter');
    await answered;
    await expect(button).toHaveAttribute('aria-pressed', 'true');
  }
  const quoted = quoteAnswer(page);
  await page.getByRole('button', { name: new RegExp(CONTINUE[locale]) }).click();
  await expect(page).toHaveURL(app('/checkout'));
  expect((await quoted).status()).toBe(201);
  await expect(page.locator('#checkoutFeeLedger')).toBeVisible();
}

export interface Quote {
  readonly quote_id: string;
  readonly lines: readonly { readonly unit_price_eur_cents: number }[];
  readonly list_subtotal_eur_cents: number;
  readonly gross_eur_cents: number;
  readonly approx_azn: number;
  readonly vat_block_state: string | null;
  readonly tier1_discount_eur_cents: number;
  readonly campaign: { readonly label_key: string; readonly percent: number } | null;
}

export const eur = (cents: number): string => `€${(cents / 100).toFixed(2)}`;

/** Every figure of the ledger is the quote's field (no client price). */
export async function expectLedger(page: Page, quote: Quote): Promise<void> {
  await expect(page.locator('#checkoutTotalEur')).toHaveText(eur(quote.gross_eur_cents));
  await expect(page.locator('#checkoutTotalAzn')).toHaveText(`≈ ${String(quote.approx_azn)} AZN*`);
  await expect(page.locator('#checkoutFeeLedger .ledger-line').first()).toContainText(
    eur(quote.list_subtotal_eur_cents),
  );
  for (const line of quote.lines)
    await expect(
      page.locator('.checkout-item-price', { hasText: eur(line.unit_price_eur_cents) }).first(),
    ).toBeVisible();
  await expect(page.locator('#paySecurelyBtn')).toContainText(eur(quote.gross_eur_cents));
  // ADR-S-T7-23b: the campaign line is the server's: its words for the campaign, its discount cents, and that discount IS the server's
  // percent of the list subtotal (the client computes nothing; this checks the server's answer is one campaign, consistently)
  if (quote.campaign !== null) {
    const offerLine = page.getByTestId('ledger-offer-line');
    await expect(offerLine).toContainText(`-${eur(quote.tier1_discount_eur_cents)}`);
    if (quote.campaign.label_key === 'campaign.founding_beta')
      await expect(offerLine.locator('[data-copy-pending="offer-founding-beta"]')).not.toHaveText('');
    else await expect(offerLine).toContainText(`−${String(quote.campaign.percent)}%`);
    expect(quote.tier1_discount_eur_cents).toBe(
      Math.round((quote.list_subtotal_eur_cents * quote.campaign.percent) / 100),
    );
  }
}

export async function fillCard(page: Page, number: string): Promise<void> {
  await page.locator('#cardNumberInput').fill(number);
  await page.locator('#cardExpInput').fill('12 / 34');
  await page.locator('#cardCvcInput').fill('123');
}
