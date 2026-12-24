// ENG-T8 P12: the back-office Campaigns tab (Module 6) on the real ops-api, and what ending a campaign means for a student who holds its
// quote. It ends the seeded Founding Beta of the scratch database (only then can another campaign be scheduled: one at a time), so it runs
// after the journeys that buy under it and while one of its 50 seats is free (the order in smoke-t7.ts). Stack: the ops-mc4 one (core +
// ops-api on the same scratch database, the edge).
import type { Page } from '@playwright/test';
import {
  app,
  expectLedger,
  fillCard,
  IMMEDIATE,
  quoteAnswer,
  seedStudentWithId,
  SERVICE_SCOPE,
  signIn as signInStudent,
  toCheckout,
  type Quote,
} from '../../support/checkout-steps.ts';
import { HOST } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { addAuthenticator, enrolAdmin, gates, ops, RUN, signIn } from '../../support/ops-journey.ts';

const SHOTS = 'test-results/campaigns-journey';
const HOUR = 3_600_000;
const inHours = (h: number): string => new Date(Date.now() + h * HOUR).toISOString().slice(0, 16);
const code = (suffix: string): string => `JRN_${RUN.toUpperCase()}_${suffix}`;

test.describe.configure({ mode: 'serial' });

async function openTab(page: Page): Promise<void> {
  await page.goto(ops('/m6/campaigns'));
  await expect(page.getByRole('heading', { name: 'Current Campaign' })).toBeVisible();
}
interface Terms {
  readonly code: string;
  readonly percent: string;
  readonly from: number;
  readonly to: number;
}
async function fillForm(page: Page, t: Terms): Promise<void> {
  await page.getByLabel(/^CODE/).fill(t.code);
  await page.getByLabel(/^DISCOUNT/).fill(t.percent);
  await page.getByLabel(/^STARTS AT/).fill(inHours(t.from));
  await page.getByLabel(/^ENDS AT/).fill(inHours(t.to));
  await page.getByLabel('REASON CODE').selectOption('DEADLINE_PUSH');
}
async function send(page: Page, t: Terms): Promise<void> {
  await fillForm(page, t);
  await expect(page.getByTestId('campaign-ok')).toBeVisible();
  await page.getByRole('button', { name: 'Propose campaign…' }).click();
  await page.getByRole('button', { name: 'Propose →' }).click();
}
/** The page behind an open dialog is inert: the next step waits until it has closed. */
const closed = (page: Page): Promise<void> => expect(page.getByRole('dialog')).toHaveCount(0);
async function propose(page: Page, t: Terms): Promise<void> {
  await send(page, t);
  await closed(page);
}
const row = (page: Page, table: 'campaign-queue' | 'campaign-history', of: string) =>
  page.getByTestId(table).locator('tr', { hasText: of });
async function decide(page: Page, button: string): Promise<void> {
  await page.getByRole('button', { name: button }).click();
  await page.getByRole('button', { name: /^Sign with passkey/ }).click();
}

test.describe('the student side', () => {
  test.use({ appSession: HOST.app });
  test('SUPER_ADMIN ends the Founding Beta by step-up while a student holds its quote: the student is shown the ordinary price and pays that', async ({
    page,
    browser,
    axe,
    expectHttpError,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.context().setExtraHTTPHeaders({ 'cf-connecting-ip': '10.12.0.9', 'x-test-ip-country': 'AZ' });
    await signInStudent(page, seedStudentWithId().email, 'en');
    await toCheckout(page, 'en', 2, expectHttpError);
    const quoted = quoteAnswer(page);
    await page.goto(app('/checkout?lang=en'));
    const held = (await (await quoted).json()) as Quote;
    expect(held.campaign, 'the Founding Beta runs and has a seat left').not.toBeNull();
    await page.locator(SERVICE_SCOPE).check();
    await page.locator(IMMEDIATE).check();
    await fillCard(page, '4242 4242 4242 4242');

    const context = await browser.newContext();
    const admin = await context.newPage();
    await admin.setViewportSize({ width: 1440, height: 900 });
    await addAuthenticator(admin);
    await enrolAdmin(admin, 'SUPER_ADMIN', 'campaign-end');
    await signIn(admin, () => undefined);
    await openTab(admin);
    await expect(admin.getByTestId('campaign-current')).toContainText('FOUNDING_BETA');
    await expect(admin.getByTestId('campaign-current')).toContainText(/\d+ \/ 50/);
    await admin.screenshot({ path: `${SHOTS}/running-super-admin.png`, fullPage: true });
    // one campaign at a time: the form says so while the Beta (no end date) runs
    await fillForm(admin, { code: code('EARLY'), percent: '20', from: 48, to: 240 });
    await expect(admin.getByTestId('campaign-violations')).toContainText('OVERLAP');
    await expect(admin.getByRole('button', { name: 'Propose campaign…' })).toBeDisabled();
    await gates(admin, axe);
    await admin.screenshot({ path: `${SHOTS}/form-overlap.png`, fullPage: true });
    await admin.getByRole('button', { name: 'End now… FOUNDING_BETA' }).click();
    await expect(admin.getByTestId('signed-payload')).toBeVisible();
    await admin.screenshot({ path: `${SHOTS}/end-step-up.png` });
    await admin.getByRole('button', { name: /^Sign with passkey/ }).click();
    await expect(admin.getByTestId('campaign-none')).toBeVisible();
    await expect(row(admin, 'campaign-history', 'FOUNDING_BETA')).toContainText('ENDED');
    // the instant the campaign really ended (`closed_at`), not a planned end: the Beta has none
    await expect(row(admin, 'campaign-history', 'FOUNDING_BETA').getByTestId('campaign-end')).toHaveText(
      new RegExp(`^ended: ${new Date().toISOString().slice(0, 7)}`),
    );
    await expect(row(admin, 'campaign-history', 'FOUNDING_BETA')).toContainText('planned end: none');
    await context.close();

    expectHttpError(409, '/api/v1/orders');
    const requoted = quoteAnswer(page);
    await page.locator('#paySecurelyBtn').click();
    const ordinary = (await (await requoted).json()) as Quote;
    expect(ordinary.campaign).toBeNull();
    await expect(
      page.getByText('The price of your shortlist has changed.', { exact: false }).first(),
    ).toBeVisible();
    await expectLedger(page, ordinary);
    await expect(page.getByTestId('ledger-offer-line').filter({ hasText: /beta/i })).toHaveCount(0);
    await expect(page.locator('s, del, strike')).toHaveCount(0);
    expect(await page.locator('#viewCheckout').innerText()).not.toMatch(
      /sold out|\bseats?\b|\bplaces? left/i,
    );
    await axe(page);
    await page.screenshot({ path: `${SHOTS}/student-price-changed-en.png`, fullPage: true });
    await page.locator(SERVICE_SCOPE).check();
    await page.locator(IMMEDIATE).check();
    await fillCard(page, '4242 4242 4242 4242');
    const ordered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/orders');
    await page.locator('#paySecurelyBtn').click();
    const order = await ordered;
    expect(order.status()).toBe(201);
    expect(order.request().postData()).not.toContain('turnstile_token');
  });
});

test.describe('the decisions', () => {
  test.use({ appSession: HOST.ops });
  test('proposed, refused, approved, cancelled, rejected, withdrawn: each decision on the real server', async ({
    page,
    axe,
    expectHttpError,
  }) => {
    test.setTimeout(240_000);
    // Finance proposes two; it may withdraw its own and decide nothing
    const dropFinance = await addAuthenticator(page);
    await enrolAdmin(page, 'FINANCE_ANALYST', 'campaigns');
    await signIn(page, expectHttpError);
    await openTab(page);
    await expect(page.getByTestId('campaign-none')).toBeVisible();
    await propose(page, { code: code('FIN_A'), percent: '10', from: 72, to: 120 });
    await expect(row(page, 'campaign-queue', code('FIN_A'))).toContainText('PROPOSED');
    await propose(page, { code: code('FIN_B'), percent: '20', from: 72, to: 120 });
    await expect(row(page, 'campaign-queue', code('FIN_B'))).toContainText('You');
    await expect(page.getByRole('button', { name: /^(Approve|Reject|Cancel)…/ })).toHaveCount(0);
    await gates(page, axe);
    await page.screenshot({ path: `${SHOTS}/queue-finance.png`, fullPage: true });
    await page.getByRole('button', { name: `Withdraw… ${code('FIN_B')}` }).click();
    await page.getByRole('button', { name: 'Withdraw →' }).click();
    await expect(row(page, 'campaign-history', code('FIN_B'))).toContainText('WITHDRAWN');
    await closed(page);

    // the sale is the only campaign a person can propose (COPY-U1 v1.7 words it); the Founding Beta's terms are fixed, so it is no option
    expect(
      await page
        .getByLabel(/^LABEL/)
        .locator('option')
        .evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value)),
    ).toEqual(['campaign.sale']);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with passkey →' })).toBeVisible();
    await dropFinance();

    await addAuthenticator(page);
    await enrolAdmin(page, 'SUPER_ADMIN', 'campaigns');
    await signIn(page, expectHttpError);
    await openTab(page);
    await decide(page, `Reject… ${code('FIN_A')}`);
    await expect(row(page, 'campaign-history', code('FIN_A'))).toContainText('REJECTED');
    await closed(page);

    // the 24-hour rule of an own proposal is the server's, said in words
    await propose(page, { code: code('SOON'), percent: '20', from: 3, to: 30 });
    await expect(row(page, 'campaign-queue', code('SOON'))).toContainText('PROPOSED');
    expectHttpError(409, new RegExp(`/api/v1/admin/pricing/campaigns/[0-9a-f-]+/approve$`));
    await decide(page, `Approve… ${code('SOON')}`);
    await expect(page.getByTestId('problem')).toContainText('24-hour rule');
    await page.screenshot({ path: `${SHOTS}/approve-refused.png` });
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await closed(page);

    await propose(page, { code: code('LATER'), percent: '10', from: 72, to: 120 });
    await page.getByRole('button', { name: `Approve… ${code('LATER')}` }).click();
    await expect(page.getByTestId('approve-warning').first()).toBeVisible();
    await gates(page, axe);
    await page.screenshot({ path: `${SHOTS}/approve-step-up.png` });
    await page.getByRole('button', { name: /^Sign with passkey/ }).click();
    await expect(row(page, 'campaign-queue', code('LATER'))).toContainText('SCHEDULED');
    await closed(page);
    await page.screenshot({ path: `${SHOTS}/queue-scheduled.png`, fullPage: true });
    await decide(page, `Cancel… ${code('LATER')}`);
    await expect(row(page, 'campaign-history', code('LATER'))).toContainText('CANCELLED');
    await expect(row(page, 'campaign-history', code('LATER')).getByTestId('campaign-end')).toHaveText(
      /^cancelled: \d{4}-.+ · You$/,
    );
    await expect(row(page, 'campaign-history', code('LATER'))).toContainText(/planned end: \d{4}-/);
    await gates(page, axe);
    await page.screenshot({ path: `${SHOTS}/history.png`, fullPage: true });
  });
});
