// T7 M-B5 M-34 + H-6: the Stage 6 legal acts and the counselor round trip against the REAL local core (no mock), plus a staff reply
// written in ops. and seen by a student who has NO Telegram (WEB_ONLY delivery), in the web thread only.
//   1. (app.) a journey student (support/apps-seed.ts) whose resolved application is put at Stage 6 by support/scratch-db.ts
//      `ready-to-submit` (the seeding apps/core's smoke-t6 s3.5 uses); then the real routes only:
//        - the lock warning first, the pack opened by a click (POST /submission-pack);
//        - Mark with the box unticked sends nothing (control);
//        - H-5: the box ticked in en, then az, then en again: drawn unticked AND Mark sends nothing;
//        - a fresh tick: POST /mark-submitted carries the COPY-U1 statement's hash of the text shown (en) -> 200 -> SUBMITTED re-read;
//        - the portal-check mute: the COPY-U1 prompt, "just mute" -> PATCH /reminders 2xx;
//        - one counselor question: the answer is text only and says who wrote it (the AI tag only on a model-written answer).
//   2. (ops.) OPS_MANAGER pauses the AI for that student (passkey step-up); the reply review states "web thread only" (telegram_linked).
//   3. (app.) the student asks again: the takeover banner; the staff reply is sent from ops. in a second context while the counselor is
//      open: it appears WITHOUT a reload (the thread is re-read during a takeover), tagged as the team, never as AI; after a reload the
//      conversation is still there (GET /counselor/messages).
//   needs: the playwright.journey.config.ts header stack (core + ops-api on the SAME scratch database, the edge with the web-app,
//   web-public and web-ops dists), INFRA_PROFILE=local PG_DATABASE=JOURNEY_PG_DATABASE=<scratch> CORE_HTTP_PORT, PROMETHEUS_VAULT_DIR.
import type { Page, Request } from '@playwright/test';
import { copySha256 } from '@prometheus/copy';
import { copyString } from '@prometheus/copy/strings';
import { execFileSync } from 'node:child_process';
import { api } from '../../../e2e/support/smoke-kit.ts';
import { seedPaidStudent, type PaidStudent } from '../../support/apps-seed.ts';
import { serverEventsOf } from '../../support/telemetry-stream.ts';
import { HOST, originUrl } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { addAuthenticator, enrolAdmin, ops, signIn as opsSignIn } from '../../support/ops-journey.ts';

const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
const SCRATCH_DB = process.env['JOURNEY_PG_DATABASE'];
const CONFIRM_KEY = 'stage6.pack.confirm_submitted_checkbox';

test.describe.configure({ mode: 'serial' });
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({
    'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}`,
    'x-test-ip-country': 'AZ',
  });
});

const app = (path: string): string => originUrl('app', path);

let student: PaidStudent;
let appId = '';

test.beforeAll(async () => {
  test.skip(SCRATCH_DB === undefined, 'JOURNEY_PG_DATABASE (a scratch prometheus_*_it database) is required');
  student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
  const resolved = student.applications.find((a) => a['status'] !== 'PAID_RESOLVING_REQ');
  const id = resolved?.['id'];
  appId = typeof id === 'string' ? id : '';
  expect(appId, 'a resolved application').toMatch(/^[0-9a-f-]{36}$/);
  execFileSync(
    process.execPath,
    ['--import', 'tsx', 'support/scratch-db.ts', SCRATCH_DB ?? '', 'ready-to-submit', appId],
    { stdio: 'pipe' },
  );
});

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

async function studentSignIn(page: Page, email = student.email, navigate = true): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  if (navigate) await page.goto(app('/sign-in?lang=en'));
  const after = Date.now() - 1000;
  await page.locator('#signInEmail').fill(email);
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('#signInCode')).toBeVisible();
  await page.locator('#signInCode').fill(await otpFor(email, after));
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('#viewMatches, #viewApplications').first()).toBeVisible({ timeout: 15_000 });
  await setLanguage(page, 'en');
}

async function setLanguage(page: Page, lang: 'az' | 'ru' | 'en'): Promise<void> {
  await page.locator(`.rail-lang-btn[lang="${lang}"]`).click();
  await expect(page.locator('html')).toHaveAttribute('lang', lang);
}

/** Every request this page makes to `path` (method + body), recorded from now on. */
function record(page: Page, method: string, path: RegExp): Request[] {
  const seen: Request[] = [];
  page.on('request', (r) => {
    if (r.method() === method && path.test(new URL(r.url()).pathname)) seen.push(r);
  });
  return seen;
}

/** The counselor's composer at 1440 (the rail): ask, and wait for the server's answer. */
async function ask(page: Page, question: string): Promise<Record<string, unknown>> {
  await page.locator('#counselorInput').fill(question);
  const answered = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/counselor/messages',
  );
  await page.locator('#counselorInput').press('Enter');
  const response = await answered;
  expect(response.status()).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

test.describe('student, Stage 6 and the counselor', () => {
  test.use({ appSession: HOST.app });

  test('M-34 Stage 6 on the real core: lock first, pack, unticked Mark sends nothing, H-5 round trip, mark-submitted, mute; one counselor question', async ({
    page,
    axe,
  }) => {
    test.setTimeout(180_000);
    await studentSignIn(page);
    await page.locator('a.nav-item[href="/applications"]').click();
    const base = `#stage-${appId}`;
    await expect(page.locator(`${base}-lock`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(`${base}-confirm-box`)).toHaveCount(0); // no confirmation before the pack is open
    const packed = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/submission-pack'));
    await page.locator(`${base}-pack`).click();
    expect((await packed).status()).toBe(200);
    const box = page.locator(`${base}-confirm-box`);
    await expect(box).not.toBeChecked();
    await expect(page.locator(`#stage-${appId}-confirm`)).toContainText(copyString('en', CONFIRM_KEY));
    await axe(page);

    const marks = record(page, 'POST', /\/mark-submitted$/);
    // control: Mark before the tick sends nothing (the button is aria-disabled, still focusable: a keyboard press is answered with the
    // helper and the focus on the box)
    await page.locator(`${base}-submitted`).press('Enter');
    await expect(box).toBeFocused();
    expect(marks).toHaveLength(0);
    // H-5: ticked in en, then az, then en again: the box is drawn unticked and the statement is NOT sent
    await box.check();
    await setLanguage(page, 'az');
    await expect(page.locator(`#stage-${appId}-confirm`)).toContainText(copyString('az', CONFIRM_KEY));
    await setLanguage(page, 'en');
    await expect(box).not.toBeChecked();
    await expect(page.locator(`${base}-submitted`)).toHaveAttribute('aria-disabled', 'true');
    await page.locator(`${base}-submitted`).press('Enter');
    await expect(box).toBeFocused();
    await page.waitForTimeout(500);
    expect(marks, 'H-5: a tick given before the round trip is not sent').toHaveLength(0);
    // a fresh tick sends the statement bound to the text shown, in the language shown
    await box.check();
    const marked = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/mark-submitted'));
    await page.locator(`${base}-submitted`).click();
    expect((await marked).status()).toBe(200);
    expect(marks).toHaveLength(1);
    expect(marks[0]?.postDataJSON()).toMatchObject({
      confirmation: { copy_key: CONFIRM_KEY, copy_sha256: copySha256('en', CONFIRM_KEY), locale: 'en' },
    });
    // the server's SUBMITTED state is re-read: the portal-check prompt replaces the pack
    await expect(page.locator(`${base}-mute`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(`${base}-confirm-box`)).toHaveCount(0);

    // one mute answer: the COPY-U1 prompt, then "just mute" (no outcome)
    await page.locator(`${base}-mute`).click();
    await expect(page.locator('[data-stage="submitted"]').first()).toContainText(
      copyString('en', 'msg.portal_mute.prompt'),
    );
    const muted = page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname.endsWith('/reminders'),
    );
    await page.locator(`${base}-just-mute`).click();
    expect((await muted).status()).toBeLessThan(300);
    // G5 (M-D item 3): the server-authoritative Stage 6 funnel steps of this student, by their real names, pack before submission
    await expect
      .poll(() => serverEventsOf(student.applicantId).includes('portal_submitted'), { timeout: 20_000 })
      .toBe(true);
    const events = serverEventsOf(student.applicantId);
    expect(events.indexOf('stage6_pack_ready')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('stage6_pack_ready')).toBeLessThan(events.indexOf('portal_submitted'));
    await axe(page);

    // one counselor question (the rail at 1440): text only, and it says who wrote it
    await expect(page.locator('#counselorDisclosure')).toHaveText(
      copyString('en', 'msg.counselor_ai_disclosure'),
    );
    const answer = await ask(page, 'Which documents do I need for my programme?');
    const bubble = page.locator('#counselorThread .chat-bubble-ai').last();
    await expect(bubble).toBeVisible();
    expect(await bubble.locator('img, script, iframe').count()).toBe(0);
    if (typeof answer['reply'] === 'string') await expect(bubble).toContainText(answer['reply'].slice(0, 40));
    // the AI tag only on a model-written answer (a static-copy fallback is not an AI message)
    await expect(bubble.locator('[data-role="AI"]')).toHaveCount(answer['is_ai_generated'] === true ? 1 : 0);
    await expect(bubble.locator('[data-role="STAFF"]')).toHaveCount(0);
    await axe(page);
  });
});

test.describe('student, the swap lock (G5)', () => {
  test.use({ appSession: HOST.app });

  test('G5 swap lock: a program change confirmed in a sheet opened BEFORE the pack is refused by the server once the pack locked the application (the refusal shown, the program unchanged)', async ({
    page,
    axe,
    expectHttpError,
  }) => {
    test.setTimeout(180_000);
    const owner = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
    const app = owner.applications.find((a) => a['status'] !== 'PAID_RESOLVING_REQ');
    const appId = typeof app?.['id'] === 'string' ? app['id'] : '';
    const programBefore = app?.['program_id'];
    execFileSync(
      process.execPath,
      ['--import', 'tsx', 'support/scratch-db.ts', SCRATCH_DB ?? '', 'ready-to-submit', appId],
      { stdio: 'pipe' },
    );
    await studentSignIn(page, owner.email);
    await page.locator('a.nav-item[href="/applications"]').click();
    const card = page.locator('.app-unlocked-card').filter({ has: page.locator(`#stage-${appId}-lock`) });
    // the sheet is opened while the application can still change program
    await card.locator('[data-swap]').first().click();
    const sheet = page.locator(`#swapModal-${appId}`);
    await expect(sheet).toBeVisible();
    await sheet.locator('input[type="radio"]').first().check();
    // meanwhile the submission pack is opened (the student's own route, e.g. in another tab): it locks the application
    expect(
      (await api('POST', `/api/v1/applications/${appId}/submission-pack`, { token: owner.token, idem: true }))
        .status,
    ).toBe(200);
    // the stale sheet's confirmation: the server's refusal, in words, and nothing changes
    expectHttpError(409, /\/api\/v1\/applications\/[^/]+\/swap$/);
    const refused = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/swap'),
    );
    await sheet.locator(`#swap-${appId}-title-confirm`).click();
    const answer = await refused;
    expect(answer.status()).toBe(409);
    expect(((await answer.json()) as { code: string }).code).toBe('SWAP_LOCKED');
    await expect(sheet.locator(`#swap-${appId}-title-error`)).toBeVisible();
    await expect(sheet.locator(`#swap-${appId}-title-error`)).not.toHaveText('');
    await axe(page);
    const after = (await api('GET', '/api/v1/applications', { token: owner.token })).body[
      'applications'
    ] as Record<string, unknown>[];
    expect(after.find((a) => a['id'] === appId)?.['program_id']).toBe(programBefore);
  });
});

test.describe('ops., the human takeover', () => {
  test.use({ appSession: HOST.ops });

  test('OPS_MANAGER pauses the AI for the student; the reply review says the web thread only (no Telegram linked)', async ({
    page,
    axe,
    expectHttpError,
  }) => {
    await addAuthenticator(page);
    await enrolAdmin(page, 'OPS_MANAGER', 'h6');
    await opsSignIn(page, expectHttpError);
    await page.goto(ops(`/m3/${student.applicantId}`));
    await page.getByRole('button', { name: 'Conversation', exact: true }).click();
    await page.getByRole('button', { name: 'Pause AI for this student…' }).click();
    const takeover = page.getByRole('dialog', { name: 'Pause the AI for this student' });
    await page.getByLabel('REASON CODE').selectOption('STUDENT_REQUEST');
    await page.getByLabel(/AUDIT NOTE/).fill('journey h6 takeover');
    await takeover.getByRole('button', { name: 'Review payload →' }).click();
    await takeover.getByRole('button', { name: /^Sign with passkey & pause AI/ }).click();
    await expect(takeover).toBeHidden();
    await expect(page.getByTestId('takeover-state')).toContainText('HUMAN TAKEOVER');
    // R7 M-2: the channel the review states comes from the 360 read (this student never linked Telegram)
    await page.getByLabel(/STAFF REPLY/).fill('A draft only.');
    await page.getByRole('button', { name: 'Review & send…' }).click();
    const send = page.getByRole('dialog', { name: 'Send this reply to the student' });
    await expect(send.getByTestId('reply-channel')).toContainText('no linked Telegram');
    await axe(page);
    await page.keyboard.press('Escape');
    await expect(send).toBeHidden();
  });
});

test.describe('student, the team answers in the web thread', () => {
  test.use({ appSession: HOST.app });

  test('H-6: during the takeover a staff reply reaches the student without Telegram and without a reload, tagged as the team; it survives a reload', async ({
    page,
    browser,
    axe,
  }) => {
    test.setTimeout(180_000);
    await studentSignIn(page);
    const answer = await ask(page, 'Can a person check my documents, please?');
    expect(answer['human_takeover']).toBe(true);
    await expect(page.locator('#counselorThread')).toContainText(
      copyString('en', 'counselor.human_takeover_active_banner'),
    );

    // the team member replies from ops. (a second browser context, its own passkey) while the student's counselor stays open
    const text = `Journey team reply ${Date.now().toString(36)}: your passport scan is fine.`;
    const staff = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': '10.9.8.7' } });
    try {
      const opsPage = await staff.newPage();
      await addAuthenticator(opsPage);
      await enrolAdmin(opsPage, 'OPS_MANAGER', 'h6r');
      await opsSignIn(opsPage, () => undefined);
      await opsPage.goto(ops(`/m3/${student.applicantId}`));
      await opsPage.getByRole('button', { name: 'Conversation', exact: true }).click();
      await expect(opsPage.getByTestId('takeover-state')).toContainText('HUMAN TAKEOVER');
      await opsPage.getByLabel(/STAFF REPLY/).fill(text);
      await opsPage.getByRole('button', { name: 'Review & send…' }).click();
      const send = opsPage.getByRole('dialog', { name: 'Send this reply to the student' });
      await send.getByRole('button', { name: 'Send reply →' }).click();
      await expect(send).toBeHidden();
      await expect(opsPage.locator('.toast-item').last()).toContainText('web thread only');
    } finally {
      await staff.close();
    }

    // no reload: the thread is re-read during the takeover
    const reply = page.locator('#counselorThread .chat-bubble-staff').filter({ hasText: text });
    await expect(reply).toBeVisible({ timeout: 30_000 });
    await expect(reply.locator('[data-role="STAFF"]')).toBeVisible();
    await expect(reply.locator('[data-role="AI"]')).toHaveCount(0);
    await axe(page);

    // the conversation is the server's: a reload draws it again (the student's question and the team's reply)
    await page.reload();
    await expect(page.locator('#counselorThread .chat-bubble-staff').filter({ hasText: text })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('#counselorThread')).toContainText('Can a person check my documents, please?');
  });
});

test.describe('student, one tab, two accounts (M-B5 H-7)', () => {
  test.use({ appSession: HOST.app });

  test("H-7: A signs out while A's history request is still in flight; B signs in in the same tab and never sees A's conversation", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const a = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
    const b = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
    const A_TEXT = `A private question ${Date.now().toString(36)}: my GPA is 4.1`;
    const B_TEXT = `B question ${Date.now().toString(36)}`;
    for (const [who, text] of [
      [a, A_TEXT],
      [b, B_TEXT],
    ] as const)
      expect(
        (
          await api('POST', '/api/v1/counselor/messages', {
            token: who.token,
            idem: true,
            body: { message: text },
          })
        ).status,
      ).toBe(200);

    // hold the FIRST history read of this tab (A's) until after A has signed out and B has signed in
    let held: { continue(): Promise<void> } | null = null;
    let release: () => void = () => undefined;
    const released = new Promise<void>((r) => (release = r));
    await page.route('**/api/v1/counselor/messages?**', async (route) => {
      if (held !== null || route.request().method() !== 'GET') return route.continue();
      held = route;
      await released;
      // the client aborted it at sign-out; the browser may no longer take the answer
      await route.continue().catch(() => undefined);
    });
    await studentSignIn(page, a.email);
    await expect.poll(() => held !== null).toBe(true);
    // sign-out inside the app (no reload): the shell, and the request, are still alive
    await page.locator('a.nav-item[href="/settings"]').click();
    await page
      .locator('.settings-session-list .settings-row')
      .filter({ has: page.locator('.settings-current-tag') })
      .getByRole('button')
      .click();
    await expect(page).toHaveURL(app('/sign-in'));
    // B signs in in the same tab, without a reload
    await studentSignIn(page, b.email, false);
    await expect(page.locator('#counselorThread')).toContainText(B_TEXT, { timeout: 15_000 });
    release();
    await page.waitForTimeout(2000);
    expect(await page.locator('body').innerText()).not.toContain(A_TEXT);
    await expect(page.locator('#counselorThread')).toContainText(B_TEXT);
  });
});
