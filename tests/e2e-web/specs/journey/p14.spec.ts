// ENG-T8 P14 on the REAL local stack (the ops-mc4 one: core + ops-api on one scratch database, the edge with all three dists):
//   per language: the essay sheet's AI notice, a health certificate uploaded and its Art. 9 consent withdrawn, the portal check-in mute
//     confirmed, then ops corrects the date of birth with the passkey, the paid student is a minor and owes the notice again;
//   ops: that correction's ticket and the student's orders, a halted experiment, a waiting settlement obligation retried now.
// Provoked on the database (support/scratch-db.ts), because a browser cannot: the Stage 6 state, the obligation in backoff, the halt.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { copySha256 } from '@prometheus/copy';
import { copyString } from '@prometheus/copy/strings';
import { api } from '../../../e2e/support/smoke-kit.ts';
import { seedPaidStudent, type AppsLocale, type PaidStudent } from '../../support/apps-seed.ts';
import { app, otpFor } from '../../support/checkout-steps.ts';
import { HOST } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { overflowCulprits, overflowX } from '../../support/layout.ts';
import { addAuthenticator, enrolAdmin, gates, ops, RUN, signIn } from '../../support/ops-journey.ts';

const SHOTS = 'test-results/p14-journey';
const LETTER = join(import.meta.dirname, '../../../e2e/fixtures/smoke-t5/letter.pdf');
const MINOR_DOB = '2010-03-20';
/** The student each language run leaves behind: a minor with a paid order. */
const students = new Map<AppsLocale, { readonly student: PaidStudent; readonly applicantId: string }>();

const scratch = (action: string, subject: string): string =>
  execFileSync(
    process.execPath,
    ['--import', 'tsx', 'support/scratch-db.ts', process.env['JOURNEY_PG_DATABASE'] ?? '', action, subject],
    { encoding: 'utf8' },
  ).trim();

/** Both widths: no overflow, axe, a picture of what is on screen. */
async function look(
  page: Page,
  axe: (page: Page) => Promise<void>,
  name: string,
  shown?: Locator,
): Promise<void> {
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const over = await overflowX(page);
    const by = over > 0 ? (await overflowCulprits(page)).join(', ') : '';
    expect(over, `${name} @${String(width)} ${by}`).toBeLessThanOrEqual(0);
    await axe(page);
    await shown?.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/${name}-${String(width)}.png` });
  }
}

async function signInStudent(page: Page, email: string, locale: AppsLocale): Promise<void> {
  // the seed signed in with a code of its own moments ago: `after` (with its second of clock slack) must lie past that mail
  await page.waitForTimeout(1_500);
  const after = Date.now() - 1000;
  await page.goto(app(`/sign-in?lang=${locale}`));
  await page.locator('#signInEmail').fill(email);
  await page.locator('.pm-email-form button[type="submit"]').click();
  await page.locator('#signInCode').fill(await otpFor(email, after));
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('a.nav-item[href="/applications"]')).toBeVisible({ timeout: 15_000 });
  await page.locator(`.rail-lang-btn[lang="${locale}"]`).click();
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

async function upload(page: Page, line: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.locator(`${line} button[id$="-pick"]`).click();
  await (
    await chooser
  ).setFiles({ name: 'letter.pdf', mimeType: 'application/pdf', buffer: readFileSync(LETTER) });
}

test.describe.configure({ mode: 'serial' });

test.describe('the student', () => {
  test.use({ appSession: HOST.app });
  for (const locale of ['en', 'az', 'ru'] as const)
    test(`${locale}: essay notice, Art. 9 withdrawal, mute confirmation, minor notice owed again`, async ({
      page,
      browser,
      axe,
    }) => {
      test.setTimeout(300_000);
      const say = (key: Parameters<typeof copyString>[1]): string => copyString(locale, key);
      await page.setViewportSize({ width: 1440, height: 900 });
      const student = await seedPaidStudent({ locale, programs: 2, resolved: 1 });
      const appId = String(student.applications.find((a) => a['status'] === 'COLLECTING_DOCS')?.['id']);
      const line = async (kind: 'essay-line' | 'health-line'): Promise<string> => {
        const added = await api('POST', `/api/v1/dev/applications/${appId}/${kind}`, {});
        expect(added.status).toBe(200);
        return `#item-${appId}-${(added.body as { checklist_item_id: string }).checklist_item_id}`;
      };
      const essay = await line('essay-line');
      const health = await line('health-line');
      await signInStudent(page, student.email, locale);
      await page.goto(app('/applications'));

      // EU AI Act Art. 50: the notice is on the sheet with the review
      await upload(page, essay);
      await expect(page.locator(`${essay}-essay`)).toBeVisible({ timeout: 120_000 });
      await page.locator(`${essay}-essay`).click();
      await expect(page.locator('.essay-disclosure')).toHaveText(say('essay.ai_disclosure'));
      await look(page, axe, `essay-${locale}`);
      await page.keyboard.press('Escape');

      // GDPR Art. 7(3): the file is stored under the consent, then the consent is withdrawn in the approved words
      const label = say('consent.art9_health.withdraw_label');
      const withdraw = page.locator(health).getByRole('button', { name: label });
      await expect(withdraw).toHaveCount(0); // control: nothing stored, nothing to withdraw here
      await page.locator(`${health}-art9-box`).check();
      await upload(page, health);
      await expect(withdraw).toBeVisible({ timeout: 60_000 });
      await look(page, axe, `art9-line-${locale}`, withdraw);
      await withdraw.click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText(say('consent.art9_health.withdraw_confirm'));
      await look(page, axe, `art9-dialog-${locale}`);
      const answered = page.waitForResponse((r) => r.url().endsWith('/art9-health/withdraw'));
      await dialog.getByRole('button', { name: label }).click();
      const answer = await answered;
      expect(answer.status()).toBe(200);
      expect(answer.request().postDataJSON()).toEqual({});
      await expect(page.locator(health)).toContainText(say('consent.art9_health.withdrawn_notice'));
      await expect(withdraw).toHaveCount(0);
      await look(page, axe, `art9-done-${locale}`, page.locator(health).locator('.app-art9-withdrawal'));
      await page.goto(app('/settings'));
      await expect(page.locator('#settingsArt9Row')).toContainText(label);
      await look(page, axe, `art9-settings-${locale}`, page.locator('#settingsArt9Row'));

      // the portal check-ins, muted by the student
      scratch('ready-to-submit', appId);
      await page.goto(app('/applications'));
      const stage = `#stage-${appId}`;
      await page.locator(`${stage}-pack`).click();
      await page.locator(`${stage}-confirm-box`).check();
      await page.locator(`${stage}-submitted`).click();
      await page.locator(`${stage}-mute`).click();
      await page.locator(`${stage}-just-mute`).click();
      const muted = page.getByText(say('msg.portal_mute.confirmed'));
      await expect(muted).toBeVisible();
      await look(page, axe, `mute-${locale}`, muted);

      // ops corrects the date of birth: the paid student is a minor
      const context = await browser.newContext();
      const admin = await context.newPage();
      await addAuthenticator(admin);
      await enrolAdmin(admin, 'SUPER_ADMIN', `p14-${locale}`);
      await signIn(admin, () => undefined);
      await admin.goto(ops('/m3'));
      await admin.getByLabel('APPLICANT ID, E-MAIL OR NAME').fill(student.email);
      await admin.keyboard.press('Enter');
      const found = admin.getByTestId('directory-table').locator('tbody tr');
      await expect(found).toHaveCount(1);
      const applicantId = (await found.getAttribute('data-applicant')) ?? '';
      await admin.goto(ops(`/m3/${applicantId}`));
      await admin.getByRole('button', { name: 'Correct profile…' }).click();
      const correct = admin.getByRole('dialog', { name: /Correct the profile of student/ });
      await admin.getByLabel('DATE OF BIRTH (YYYY-MM-DD)').fill(MINOR_DOB);
      await correct.getByLabel(/MANDATORY AUDIT REASON/).fill('journey dob typo');
      await correct.getByRole('button', { name: 'Review payload →' }).click();
      await correct.getByRole('button', { name: /^Sign with passkey & correct profile/ }).click();
      await expect(correct).toBeHidden();
      await context.close();
      students.set(locale, { student, applicantId });

      // the notice is owed: it stands in for the portal's views, Settings stays open, the acknowledgement binds the text shown
      await page.goto(app('/matches'));
      const owed = page.locator('#viewMinorReack');
      await expect(owed).toContainText(say('auth.signup.minor_notice'));
      await expect(page.locator('#viewMatches')).toHaveCount(0);
      await look(page, axe, `reack-${locale}`);
      await page.goto(app('/settings'));
      await expect(page.locator('#settingsArt9Row')).toBeVisible();
      await page.goto(app('/matches'));
      const acked = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/minor-notice/ack'));
      await owed.locator('.btn-charcoal-md').click();
      const ack = await acked;
      expect(ack.status()).toBe(200);
      expect(ack.request().postDataJSON()).toEqual({
        locale,
        copy_sha256: copySha256(locale, 'auth.signup.minor_notice'),
      });
      await expect(page.locator('#viewMatches')).toBeVisible();
      await page.reload();
      await expect(page.locator('#viewMatches')).toBeVisible(); // the server's answer, not the page's memory
      await expect(owed).toHaveCount(0);
    });
});

test.describe('the back office', () => {
  test.use({ appSession: HOST.ops });
  test('SUPER_ADMIN: the correction ticket, the student’s orders, a halted experiment, retry now', async ({
    page,
    axe,
    expectHttpError,
  }) => {
    test.setTimeout(180_000);
    const run = students.get('en');
    if (run === undefined) throw new Error('needs the en student of this file');
    await page.setViewportSize({ width: 1440, height: 900 });
    await addAuthenticator(page);
    await enrolAdmin(page, 'SUPER_ADMIN', 'p14');
    await signIn(page, expectHttpError);

    await page
      .getByRole('button', { name: /MINOR_CORRECTION_PAID_ORDER/ })
      .first()
      .click();
    await expect(page.getByTestId('ticket-what')).toContainText('without a guardian');
    await axe(page);
    await page.screenshot({ path: `${SHOTS}/ops-ticket.png` });

    await page.goto(ops(`/m3/${run.applicantId}`));
    await page.getByRole('button', { name: 'Orders', exact: true }).click();
    await expect(page.getByTestId('applicant-orders')).toContainText(run.student.order.ref);
    await gates(page, axe);
    await page.screenshot({ path: `${SHOTS}/ops-orders.png`, fullPage: true });

    const experiment = `journey_${RUN}`;
    scratch('halt-experiment', experiment);
    await page.goto(ops('/m8'));
    const card = page.getByTestId('exp-card').filter({ hasText: experiment });
    await expect(card.getByTestId('exp-halt')).toContainText('gave up in a variant');
    await gates(page, axe);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/ops-halted.png` });

    const id = scratch('stuck-obligation', run.student.order.id);
    await page.goto(ops('/m6/settlement'));
    await page.getByRole('button', { name: /^All/i }).click();
    const waiting = page.getByTestId('settlement-table').locator(`tr:has(th[title="${id}"])`);
    await waiting.getByRole('button', { name: /^Retry now…/ }).click();
    await page.getByLabel(/^TICKET REFERENCE/).fill('OPS-4711');
    await page.getByRole('button', { name: 'Review payload →' }).click();
    await expect(page.getByTestId('signed-payload')).toContainText('RETRY_AFTER_CAUSE_FIXED');
    await axe(page);
    await page.screenshot({ path: `${SHOTS}/ops-retry-step-up.png` });
    await page.getByRole('button', { name: /^Sign with passkey/ }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // the core drives it now, not in an hour: the order is paid, so the close finds nothing to close
    await expect(async () => {
      await page.reload();
      await page.getByRole('button', { name: /^All/i }).click();
      await expect(waiting).toContainText('SUCCEEDED', { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await gates(page, axe);
    await page.screenshot({ path: `${SHOTS}/ops-retried.png`, fullPage: true });
  });
});
