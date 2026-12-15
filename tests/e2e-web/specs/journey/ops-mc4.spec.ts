// ENG-T7 M-C4: Module 3 (Student 360) and Module 5 (portal health) of the back-office through the REAL local stack: the Caddy edge serving
// apps/web-ops/dist, the built ops-api AND a built public core on ONE scratch database (the core only to seed a student through the real
// student surfaces: support/apps-seed.ts), admins and passkeys made only by the provisioning CLI and the app's /enrol page, every sign-in and
// every step-up a real WebAuthn ceremony in Chromium's CDP virtual authenticator, under the auto-guard (zero storage, only
// __Host-ops_session, nothing off-origin, no CSP report):
//   SUPER_ADMIN: directory (masked) -> keyboard search by exact e-mail -> 360 masked -> break-glass reveal signed with the passkey -> the
//     identity unmasked; navigation to M5 leaves none of it in the page; sign-out likewise; M5 board; gates at 1440/1024 + axe;
//   OPS_MANAGER: deep link to the 360, a checklist item waived (confirmed), record-as-submitted refused by the server in words, AI paused
//     by passkey, a staff reply sent and read back in the thread, the AI handed back, a profile correction signed;
//   per role: Student Support masked only (no reveal), Wiki Editor and Finance refused M3/M5 by the page and by the server.
//   needs: the playwright.journey.config.ts header stack for ops-journey PLUS a public core on the same scratch database
//   (CORE_HTTP_PORT, PG_DATABASE, INFRA_PROFILE=local, `pnpm e2e:seed` done) and PROMETHEUS_VAULT_DIR.
import { execFileSync } from 'node:child_process';
import { seedPaidStudent, type PaidStudent } from '../../support/apps-seed.ts';
import { HOST } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { addAuthenticator, enrolAdmin, gates, ops, signIn } from '../../support/ops-journey.ts';

test.use({ appSession: HOST.ops });
test.describe.configure({ mode: 'serial' });
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}` });
});

/** The seed's synthetic student (apps-seed.ts): never a real person. */
const SEED_NAME = 'Aysel Mammadova';
let student: PaidStudent;
let applicantId = '';

test.beforeAll(async () => {
  student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
});

const reasonOf = (what: string) => `journey ${what}: verify the student file for the ticket`;

test('SUPER_ADMIN: masked directory, keyboard search, 360 masked, passkey break-glass reveal, cleared by navigation and sign-out; M5', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'm3');
  await signIn(page, expectHttpError);

  await page.getByRole('link', { name: /Student 360/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Student 360°' })).toBeVisible();
  await expect(page.getByTestId('directory-table')).toBeVisible();
  await expect(page.getByTestId('directory-table')).not.toContainText(SEED_NAME);
  await gates(page, axe);

  // R7 H-2: every request URL of this page is recorded; the typed e-mail may travel in a POST body only
  const urls: string[] = [];
  page.on('request', (r) => urls.push(r.url()));
  const searched = page.waitForRequest(
    (r) => new URL(r.url()).pathname === '/api/v1/admin/applicants/search',
  );
  // keyboard only: the search field, the exact e-mail, Enter
  await page.getByLabel('APPLICANT ID, E-MAIL OR NAME').focus();
  await page.keyboard.type(student.email);
  await page.keyboard.press('Enter');
  const search = await searched;
  expect(search.method()).toBe('POST');
  expect((search.postDataJSON() as { q: string }).q).toBe(student.email);
  const rows = page.getByTestId('directory-table').locator('tbody tr');
  await expect(rows).toHaveCount(1);
  applicantId = (await rows.first().getAttribute('data-applicant')) ?? '';
  expect(applicantId).toMatch(/^[0-9a-f-]{36}$/);
  const row = page.locator(`[data-applicant="${applicantId}"]`);
  await expect(row).toContainText('A****');
  await expect(page).toHaveURL(ops('/m3'));
  const open = row.getByRole('link', { name: /Open 360°/ });
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(ops(`/m3/${applicantId}`));
  await expect(page.getByTestId('pii-state')).toHaveText('PII MASKED');
  await expect(page.getByTestId('identity')).not.toContainText(SEED_NAME);
  await gates(page, axe);

  // break-glass: the reason, the exact payload and its hash, a real passkey assertion
  const reveal = page.getByRole('button', { name: 'Reveal PII (break-glass)…' });
  await reveal.click();
  const modal = page.getByRole('dialog', { name: /Reveal the PII of student/ });
  await page.getByLabel(/BREAK-GLASS REASON/).fill(reasonOf('reveal'));
  await modal.getByRole('button', { name: 'Review payload →' }).click();
  await expect(modal.getByTestId('signed-payload')).toContainText(applicantId);
  await expect(modal.getByTestId('payload-sha256')).toHaveText(/SHA-256: [0-9a-f]{64}/);
  await axe(page);
  await modal.getByRole('button', { name: /^Sign with passkey & reveal/ }).click();
  await expect(modal).toBeHidden();
  await expect(page.getByTestId('identity')).toContainText(SEED_NAME);
  await expect(page.getByTestId('identity')).toHaveAttribute('data-pii', 'revealed');
  await expect(page.getByTestId('pii-state')).toContainText('PII REVEALED');
  await gates(page, axe);

  // navigation: nothing of the revealed file stays in the page
  await page.getByRole('link', { name: /Portal Adapters/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Portal Adapter Health Board' })).toBeVisible();
  await expect(page.getByTestId('portals-table').or(page.getByTestId('portals-empty'))).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain(SEED_NAME);
  await gates(page, axe);

  for (const typed of [student.email, encodeURIComponent(student.email), student.email.split('@')[0] ?? ''])
    expect(urls.filter((u) => u.includes(typed))).toEqual([]);
  // sign-out takes the whole session's data with it
  await page.goto(ops(`/m3/${applicantId}`));
  await expect(page.getByTestId('identity')).toContainText(SEED_NAME); // the grant is still live: the server answers unmasked
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in with passkey →' })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain(SEED_NAME);
});

test('OPS_MANAGER: waive an item, a refusal in words, AI paused by passkey, a staff reply in the thread, AI handed back, profile corrected', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'OPS_MANAGER', 'm3');
  await signIn(page, expectHttpError);
  await page.goto(ops(`/m3/${applicantId}`));
  await expect(page.getByTestId('pii-state')).toHaveText('PII MASKED');

  await page.getByRole('button', { name: 'Applications', exact: true }).click();
  const waive = page.getByRole('button', { name: /^Waive… / }).first();
  await waive.click();
  const waiveModal = page.getByRole('dialog', { name: /^Waive / });
  await page.getByLabel('WAIVER REASON').selectOption('PROVIDED_OFFLINE');
  await waiveModal.getByRole('button', { name: 'Waive item →' }).click();
  await expect(waiveModal).toBeHidden();
  await expect(page.locator('.toast-item').last()).toContainText('ITEM WAIVED');
  await expect(page.locator('.swiss-table').getByText('WAIVED', { exact: true }).first()).toBeVisible();

  await page.getByRole('button', { name: 'Record as submitted…' }).first().click();
  const submit = page.getByRole('dialog', { name: /Record the application as submitted/ });
  await page.getByLabel('NOTE CODE').selectOption('STUDENT_CONFIRMED_ON_PORTAL');
  expectHttpError(409, /\/api\/v1\/admin\/applications\/[^/]+\/mark-submitted$/);
  await submit.getByRole('button', { name: 'Record submitted →' }).click();
  await expect(submit.getByTestId('problem')).toContainText('has not started the hand-over');
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(submit).toBeHidden();

  await page.getByRole('button', { name: 'Conversation', exact: true }).click();
  await expect(page.getByTestId('reply-needs-takeover')).toBeVisible();
  await page.getByRole('button', { name: 'Pause AI for this student…' }).click();
  const takeover = page.getByRole('dialog', { name: 'Pause the AI for this student' });
  await page.getByLabel('REASON CODE').selectOption('STUDENT_REQUEST');
  await page.getByLabel(/AUDIT NOTE/).fill('journey takeover');
  await takeover.getByRole('button', { name: 'Review payload →' }).click();
  await takeover.getByRole('button', { name: /^Sign with passkey & pause AI/ }).click();
  await expect(takeover).toBeHidden();
  await expect(page.getByTestId('takeover-state')).toContainText('HUMAN TAKEOVER');
  const text = `Journey reply ${Date.now().toString(36)}: we are checking your documents.`;
  await page.getByLabel(/STAFF REPLY/).fill(text);
  await page.getByRole('button', { name: 'Review & send…' }).click();
  const send = page.getByRole('dialog', { name: 'Send this reply to the student' });
  await expect(send.getByTestId('reply-preview')).toHaveText(text);
  await send.getByRole('button', { name: 'Send reply →' }).click();
  await expect(send).toBeHidden();
  await expect(page.getByTestId('thread')).toContainText(text);
  await gates(page, axe);
  await page.getByRole('button', { name: 'Hand back to the AI…' }).click();
  const back = page.getByRole('dialog', { name: 'Hand the conversation back to the AI' });
  await page.getByLabel('REASON CODE').selectOption('STUDENT_REQUEST');
  await page.getByLabel(/AUDIT NOTE/).fill('journey hand back');
  await back.getByRole('button', { name: 'Review payload →' }).click();
  await back.getByRole('button', { name: /^Sign with passkey & hand back/ }).click();
  await expect(page.getByTestId('takeover-state')).toContainText('AI COUNSELOR ACTIVE');

  await page.getByRole('button', { name: 'Correct profile…' }).click();
  const correct = page.getByRole('dialog', { name: /Correct the profile of student/ });
  await page.getByLabel('DATE OF BIRTH (YYYY-MM-DD)').fill('2000-01-02');
  await correct.getByLabel(/MANDATORY AUDIT REASON/).fill('journey dob typo');
  await correct.getByRole('button', { name: 'Review payload →' }).click();
  await expect(correct.getByTestId('signed-payload')).toContainText('2000-01-02');
  await correct.getByRole('button', { name: /^Sign with passkey & correct profile/ }).click();
  await expect(correct).toBeHidden();
  await expect(page.locator('.toast-item').last()).toContainText('PROFILE CORRECTED');
});

test('per role: Student Support masked only; Wiki Editor and Finance refused M3 / M5 by the page and the server', async ({
  page,
  axe,
  expectHttpError,
}) => {
  const removeSupport = await addAuthenticator(page);
  await enrolAdmin(page, 'STUDENT_SUPPORT', 'm3');
  await signIn(page, expectHttpError);
  await page.goto(ops(`/m3/${applicantId}`));
  await expect(page.getByTestId('pii-state')).toHaveText('PII MASKED');
  await expect(page.getByText('MASKED ONLY FOR YOUR ROLE')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reveal PII (break-glass)…' })).toHaveCount(0);
  // R7 M-7: the server refuses the action itself, whatever the client offers (the role gate answers before any body is read)
  const reveal = await page.request.post(ops(`/api/v1/admin/applicants/${applicantId}/pii-reveal`), {
    headers: { origin: ops('').replace(/\/$/, '') },
    data: {
      payload: { applicant_id: applicantId, reason: 'journey refusal control for the role' },
      assertion: {},
    },
  });
  expect(reveal.status()).toBe(403);
  await gates(page, axe);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in with passkey →' })).toBeVisible();

  await removeSupport();
  for (const [role, path, api] of [
    ['WIKI_EDITOR', '/m3', '/api/v1/admin/applicants'],
    ['FINANCE_ANALYST', '/m5', '/api/v1/admin/portals/health'],
  ] as const) {
    // each role its own authenticator: a discoverable sign-in must not pick the previous role's passkey
    const remove = await addAuthenticator(page);
    await enrolAdmin(page, role, 'm3');
    await signIn(page, expectHttpError);
    await page.goto(ops(path));
    await expect(page.getByTestId('forbidden')).toBeVisible();
    await axe(page);
    expect((await page.request.get(ops(api))).status()).toBe(403);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with passkey →' })).toBeVisible();
    await remove();
  }
});

test('C-12 SUPER_ADMIN M6: the paid order is looked up by its reference and SHOWN; the refund request signs that order (control: an edited reference disables the actions)', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'c12');
  await signIn(page, expectHttpError);
  await page.goto(ops('/m6/orders'));
  const open = page.getByRole('button', { name: 'Request refund…' });
  const input = page.getByLabel('ORDER ID OR REFERENCE');
  await input.fill(student.order.ref);
  await expect(open).toBeDisabled();
  await page.getByRole('button', { name: 'Look up order' }).click();
  const shown = page.getByTestId('order-shown');
  await expect(shown).toContainText(student.order.ref);
  await expect(shown).toContainText(student.order.id);
  await expect(shown).toContainText('PAID');
  await expect(open).toBeEnabled();
  await gates(page, axe);
  await input.fill(`${student.order.ref}X`);
  await expect(open).toBeDisabled(); // a different reference is a different order until looked up
  await input.fill(student.order.ref);
  await page.getByRole('button', { name: 'Look up order' }).click();
  await expect(shown).toContainText(student.order.ref);
  await open.click();
  const modal = page.getByRole('dialog', { name: /^Request a refund on order/ });
  await page.getByLabel('AMOUNT (EUR)').fill('1');
  await page.getByLabel('REASON CODE').selectOption('DUPLICATE_CHARGE');
  await modal.getByRole('button', { name: 'Review payload →' }).click();
  await expect(modal.getByTestId('signed-payload')).toContainText(student.order.id);
  await axe(page);
  await modal.getByRole('button', { name: /^Sign with passkey & request refund/ }).click();
  await expect(modal).toBeHidden();
  await expect(page.getByTestId('refund-answer')).toBeVisible();
});

test('M-15 a second Escape while a request is in flight keeps the dialog: ConfirmModal and StepUpModal stay open, the lost answer is locked and the retry is the SAME key', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'OPS_MANAGER', 'm15');
  await signIn(page, expectHttpError);
  await page.goto(ops(`/m3/${student.applicantId}`));
  // a held request that is then answered 503 (no definite answer), recording each Idempotency-Key
  const hold = async (suffix: string) => {
    const keys: (string | null)[] = [];
    let release: () => void = () => undefined;
    const released = new Promise<void>((r) => (release = r));
    await page.route(`**/api/v1/admin/**${suffix}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key'] ?? null);
      if (keys.length > 1) return route.continue(); // the retry reaches the real server
      await released;
      await route.fulfill({
        status: 503,
        contentType: 'application/problem+json',
        body: '{"type":"about:blank","title":"x","status":503,"code":"DEPENDENCY_DEGRADED"}',
      });
    });
    return { keys, release: () => release() };
  };

  // StepUpModal: pause the AI
  const takeoverNet = await hold('/human-takeover');
  await page.getByRole('button', { name: 'Conversation', exact: true }).click();
  await page.getByRole('button', { name: 'Pause AI for this student…' }).click();
  const takeover = page.getByRole('dialog', { name: 'Pause the AI for this student' });
  await page.getByLabel('REASON CODE').selectOption('STUDENT_REQUEST');
  await page.getByLabel(/AUDIT NOTE/).fill('journey m15 takeover');
  await takeover.getByRole('button', { name: 'Review payload →' }).click();
  await takeover.getByRole('button', { name: /^Sign with passkey & pause AI/ }).click();
  await expect.poll(() => takeoverNet.keys.length).toBe(1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape'); // Chromium: the second cancel is not cancelable and closes the dialog natively
  await page.waitForTimeout(400);
  await expect(takeover).toBeVisible();
  expectHttpError(503, /\/api\/v1\/admin\/applicants\/[^/]+\/human-takeover$/);
  takeoverNet.release();
  await expect(takeover.getByTestId('unknown-outcome')).toBeVisible();
  await axe(page);
  await takeover.getByRole('button', { name: 'Retry the same request (passkey)' }).click();
  await expect(takeover).toBeHidden();
  expect(takeoverNet.keys[1]).toBe(takeoverNet.keys[0]);
  await expect(page.getByTestId('takeover-state')).toContainText('HUMAN TAKEOVER');

  // ConfirmModal: the staff reply
  const replyNet = await hold('/messages');
  await page.getByLabel(/STAFF REPLY/).fill('Journey reply after the second Escape.');
  await page.getByRole('button', { name: 'Review & send…' }).click();
  const send = page.getByRole('dialog', { name: 'Send this reply to the student' });
  await send.getByRole('button', { name: 'Send reply →' }).click();
  await expect.poll(() => replyNet.keys.length).toBe(1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await expect(send).toBeVisible();
  expectHttpError(503, /\/api\/v1\/admin\/applicants\/[^/]+\/messages$/);
  replyNet.release();
  await expect(send.getByTestId('unknown-outcome')).toBeVisible();
  await send.getByRole('button', { name: /Retry the same request/ }).click();
  await expect(send).toBeHidden();
  expect(replyNet.keys[1]).toBe(replyNet.keys[0]);
  await expect(page.getByTestId('thread')).toContainText('Journey reply after the second Escape.');
});

test('G5 ops re-resolve: an application in OPS_REVIEW_REQ is re-resolved from the 360 (a note code, confirmed; the server answers it back to PAID_RESOLVING_REQ, audit-logged)', async ({
  page,
  axe,
  expectHttpError,
}) => {
  const target = student.applications.at(-1)?.['id'];
  expect(typeof target).toBe('string');
  // the state a stuck requirement resolution leaves (scratch database, journey student only: support/scratch-db.ts ops-review)
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'support/scratch-db.ts',
      process.env['JOURNEY_PG_DATABASE'] ?? '',
      'ops-review',
      String(target),
    ],
    { stdio: 'pipe' },
  );
  await addAuthenticator(page);
  await enrolAdmin(page, 'OPS_MANAGER', 'reresolve');
  await signIn(page, expectHttpError);
  await page.goto(ops(`/m3/${student.applicantId}`));
  await page.getByRole('button', { name: 'Applications', exact: true }).click();
  // the row of the application in review: the only one offered "Close as ineligible…"
  const row = page
    .locator('div, td, li')
    .filter({ has: page.getByRole('button', { name: 'Close as ineligible…' }) })
    .last();
  await row.getByRole('button', { name: 'Re-resolve requirements…' }).click();
  const modal = page.getByRole('dialog', { name: 'Re-resolve the requirements' });
  await page.getByLabel('NOTE CODE').selectOption('OTHER_SEE_TICKET');
  await axe(page);
  const answered = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/re-resolve'),
  );
  await modal.getByRole('button', { name: 'Re-resolve →' }).click();
  expect((await answered).status()).toBe(200);
  await expect(modal).toBeHidden();
  await expect(page.locator('.toast-item').last()).toContainText('is now PAID_RESOLVING_REQ');
  // audit-logged: the row in the ops audit view (M6; OPS_MANAGER reads the whole log), this action on this application
  await page.goto(ops('/m6/audit'));
  await expect(
    page
      .getByTestId('audit-table')
      .locator('tr', { hasText: 'APPLICATION_RE_RESOLVED' })
      .filter({ hasText: String(target) }),
  ).toHaveCount(1);
});
