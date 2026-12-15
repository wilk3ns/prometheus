// ENG-T7 M-B4: Stage 4 Applications (`/applications`, port of vault mockup/dashboard.html #viewApplications) and the Telegram upload deep
// link (`/vault/upload#t=`) through the REAL local stack: the Caddy edge serving the local-adapter build of apps/web-app, and a real
// apps/core on a scratch database. Each test seeds its own student with PAID applications through the real surfaces only
// (support/apps-seed.ts: e-mail OTP, Profile Gate, signed voice post-call, /cart/quote, a self-paid /orders with the COPY-U1 waivers, the
// stripe-fake + signed webhook), then signs in in the browser by the Mailpit code.
//   - workspace, az/ru/en x 390/768/1440: a resolved application (timeline, phase groups, COPY-U1 in-person health line, live checklist
//     states) next to one still resolving (its studio waiting state, polled); axe, no overflow, no Ember, under the auto-guard (zero storage,
//     only the session cookie, nothing off-origin, no undeclared CSP report);
//   - keyboard-only upload: Tab to a row's picker, Enter opens the chooser; a wrong type is refused client-side with the COPY-U1 text and
//     nothing is sent; a synthetic PDF takes the real pipeline (R4c M-26): `POST /documents/upload-url` (201, slot / size / mime asserted),
//     the browser PUT to the presigned local object store, `POST /documents/:id/confirm` (202, the hash), the doc-sandbox verdict
//     (REJECTED: the bytes are not a PDF) with its COPY-U1 issue text;
//   - `#t=` deep link: the fragment is gone from the address bar on load, the token is redeemed exactly once with the real route (an unknown
//     token -> NOT_FOUND -> the studio notice), a signed-out entry keeps the token through the e-mail sign-in and lands on its page;
//   - mockup comparison (1440 / 390): bands, pixel diff and interaction parity of the Applications view, kept as app-applications-* pairs.
//   needs: the playwright.journey.config.ts header stack, plus INFRA_PROFILE=local PG_DATABASE=<scratch> CORE_HTTP_PORT=<core> and
//   PROMETHEUS_VAULT_DIR (the seed's catalogue fixtures and the mockup).
import type { Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { copyString } from '@prometheus/copy/strings';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api } from '../../../e2e/support/smoke-kit.ts';
import { seedPaidStudent, type AppsLocale } from '../../support/apps-seed.ts';
import { zipEntryNames } from '../../support/zip-entries.ts';
import { HOST, originUrl } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';
import {
  KEEP,
  OUT,
  keep,
  mockupPage,
  pixelDiff,
  serveMockup,
  settle,
  unionBox,
} from '../../support/mockup-compare.ts';

const LOCALES: readonly AppsLocale[] = ['az', 'ru', 'en'];
const WIDTHS = [390, 768, 1440] as const;
const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const HERE = import.meta.dirname;
const ROOT = join(HERE, '../../../..');
const FONT_ASSETS = join(ROOT, 'apps/web-public/dist/client/_astro');
const SHOTS = 'test-results/applications-journey';
/** The local object store the presigned URLs name (scripts/env.mjs S3_ENDPOINT); the browser PUTs to it (local CSP + MinIO CORS). */
const BLOB = /^http:\/\/localhost:9000\//;

test.use({ appSession: HOST.app });
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({
    'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}`,
    'x-test-ip-country': 'AZ',
  });
});

const app = (path: string): string => originUrl('app', path);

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

/** The e-mail code sign-in on the page the browser is on (the sign-in screen), ending wherever the app sends the session. */
async function codeSignIn(page: Page, email: string): Promise<void> {
  const after = Date.now() - 1000;
  await page.locator('#signInEmail').fill(email);
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('#signInCode')).toBeVisible();
  await page.locator('#signInCode').fill(await otpFor(email, after));
  await page.locator('.pm-email-form button[type="submit"]').click();
}

async function signIn(page: Page, email: string, locale: AppsLocale): Promise<void> {
  await page.goto(app(`/sign-in?lang=${locale}`));
  await codeSignIn(page, email);
  await expect(page.locator('#viewMatches, #viewApplications').first()).toBeVisible({ timeout: 15_000 });
  const narrow = (page.viewportSize()?.width ?? 1440) <= 820;
  if (narrow) await page.locator('.mobile-topbar .icon-btn-dark').click();
  await page.locator(`.rail-lang-btn[lang="${locale}"]`).click();
  if (narrow) await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

async function openApplications(page: Page): Promise<void> {
  const narrow = (page.viewportSize()?.width ?? 1440) <= 820;
  if (narrow) await page.locator('.mobile-topbar .icon-btn-dark').click();
  await page.locator('a.nav-item[href="/applications"]').click();
  if (narrow) await page.keyboard.press('Escape');
  await expect(page).toHaveURL(app('/applications'));
  await expect(page.locator('.app-unlocked-card').first()).toBeVisible({ timeout: 15_000 });
}

async function expectLayout(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
  const perViewport = await countPrimaryCtasPerViewport(page);
  expect(
    Math.max(0, ...perViewport),
    `Ember CTAs per viewport ${JSON.stringify(perViewport)}`,
  ).toBeLessThanOrEqual(1);
}

/** Presses Tab until `selector` has focus (keyboard reachability in document order). */
async function tabTo(page: Page, selector: string, limit = 160): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    if (await page.locator(selector).evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`${selector} not reachable with Tab`);
}

/** A tiny synthetic PDF (no real document, no personal data). */
const SYNTHETIC_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
);

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test(`workspace ${locale} @ ${String(width)}: timeline, phases, COPY-U1 health line, resolving card, keyboard upload to the boundary`, async ({
      page,
      axe,
    }) => {
      test.setTimeout(240_000);
      await page.setViewportSize({ width, height: 900 });
      const student = await seedPaidStudent({ locale, programs: 2, resolved: 1 });
      const resolved = student.applications.find((a) => a['status'] === 'COLLECTING_DOCS');
      expect(resolved, 'one application resolved by WF-02').toBeDefined();
      await signIn(page, student.email, locale);
      await openApplications(page);

      const card = page.locator(`#app-${String(resolved?.['id'])}`);
      await expect(card.locator('.mono-tag-emerald').first()).toBeVisible();
      await expect(card.locator('.app-timeline li[aria-current="step"]')).toHaveCount(1);
      // every server line is a row; health data presented on arrival says so in COPY-U1 words and offers no upload
      const lines = resolved?.['checklist'] as readonly { requirement_code: string }[];
      await expect(card.locator('li.app-check-item')).toHaveCount(lines.length);
      if (lines.some((l) => l.requirement_code === 'OCCUPATIONAL_MEDICAL_EXAM'))
        await expect(card).toContainText(copyString(locale, 'vault.health.on_arrival_no_upload'));
      // the second program is still being resolved: its waiting state, no checklist
      const waiting = page
        .locator('.app-unlocked-card')
        .filter({ has: page.locator('.app-status-note .app-spinner') });
      if (student.applications.some((a) => a['status'] === 'PAID_RESOLVING_REQ'))
        await expect(waiting).toHaveCount(1);
      await expect(page.locator('#viewApplications')).not.toContainText(/whatsapp|co-?pilot|auto-?fill/i);
      await expectLayout(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/workspace-${locale}-${String(width)}.png`, fullPage: true });

      // keyboard only: the PASSPORT row's picker
      const row = card
        .locator('li.app-check-item')
        .filter({ has: page.locator('button[id$="-pick"]') })
        .first();
      const pickId = await row.locator('button[id$="-pick"]').getAttribute('id');
      await tabTo(page, `#${pickId ?? ''}`);
      let chooser = page.waitForEvent('filechooser');
      await page.keyboard.press('Enter');
      await (
        await chooser
      ).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic') });
      await expect(row.locator('.app-issue')).toContainText(
        copyString(locale, 'doc.issue.invalid_format_or_corrupt'),
      );

      // R4c M-26: a synthetic PDF through the REAL pipeline (the local edge's app. CSP and MinIO CORS name the local object store, builder
      // c24483b): upload-url -> the browser PUT to the presigned URL -> confirm (same hash) -> the doc-sandbox verdict, read until it lands.
      // The bytes are not a real PDF: the sandbox rejects them, and the row says why in the COPY-U1 text. No CSP refusal is declared.
      const put = page.waitForResponse((r) => BLOB.test(r.url()) && r.request().method() === 'PUT');
      const confirmed = page.waitForResponse((r) =>
        /\/api\/v1\/documents\/[^/]+\/confirm$/.test(new URL(r.url()).pathname),
      );
      const slotted = page.waitForResponse(
        (r) => new URL(r.url()).pathname === '/api/v1/documents/upload-url',
      );
      chooser = page.waitForEvent('filechooser');
      await page.locator(`#${pickId ?? ''}`).focus();
      await page.keyboard.press('Enter');
      await (
        await chooser
      ).setFiles({ name: 'scan.pdf', mimeType: 'application/pdf', buffer: SYNTHETIC_PDF });
      const answer = await slotted;
      expect(answer.status()).toBe(201);
      const sent = JSON.parse(answer.request().postData() ?? '{}') as Record<string, unknown>;
      expect(sent['size_bytes']).toBe(SYNTHETIC_PDF.length);
      expect(sent['mime']).toBe('application/pdf');
      expect(JSON.stringify(Object.keys(sent).sort())).toBe('["mime","size_bytes","slot_group_id"]');
      const slot = (await answer.json()) as { upload_url: string; method: string };
      expect(slot.method).toBe('PUT');
      expect(slot.upload_url).toMatch(BLOB);
      expect((await put).status()).toBeLessThan(300);
      const confirm = await confirmed;
      expect(confirm.status()).toBe(202);
      expect(JSON.parse(confirm.request().postData() ?? '{}')).toEqual({
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      await expect(row.locator('.app-issue.is-crimson')).toContainText(
        copyString(locale, 'doc.issue.invalid_format_or_corrupt'),
        { timeout: 90_000 },
      );
      await page.screenshot({ path: `${SHOTS}/upload-boundary-${locale}-${String(width)}.png` });
    });
  }
}

test('#t= deep link: scrubbed on load, redeemed once with the real route, the notice; signed out keeps it through sign-in', async ({
  page,
  axe,
  expectHttpError,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
  // a well-formed token that is not this student's (minting a real one needs a linked Telegram chat): the server answers NOT_FOUND,
  // uniformly, so a token cannot be probed (msg/app/upload-links.ts)
  const token = 'Q'.repeat(43);
  const redeems: string[] = [];
  const leaked: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/v1/vault/upload-links/redeem') redeems.push(r.postData() ?? '');
    // the fragment never travels in a URL or a header (the page load itself carries no fragment on the wire)
    else if (r.url().includes(token) || Object.values(r.headers()).some((v) => v.includes(token)))
      leaked.push(r.url());
  });
  expectHttpError(404, '/api/v1/vault/upload-links/redeem');
  // signed out: the guard sends the page to sign-in; the token stays held in memory only
  await page.goto(app(`/vault/upload#t=${token}`));
  await expect(page.locator('#signInEmail')).toBeVisible({ timeout: 15_000 });
  expect(new URL(page.url()).hash).toBe('');
  await codeSignIn(page, student.email);
  await expect(page).toHaveURL(app('/applications'), { timeout: 15_000 });
  const notice = page.locator('#vaultLinkNotice');
  await expect(notice).toBeVisible();
  await expect(notice).toBeFocused();
  await expect(page.locator('.app-unlocked-card').first()).toBeVisible();
  expect(redeems).toEqual([JSON.stringify({ token })]);
  expect(leaked).toEqual([]);
  await axe(page);
  // a second visit of the page redeems nothing (single hand-over)
  await page.locator('a.nav-item[href="/"]').click();
  await page.locator('a.nav-item[href="/applications"]').click();
  await expect(page.locator('.app-unlocked-card').first()).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect(redeems).toHaveLength(1);
});

/** A REAL vault upload deep-link token minted on the scratch database by the core's test-only CLI (apps/core/test/support/mint-vault-token.ts). */
function mintToken(applicantId: string): string {
  return execFileSync(
    process.execPath,
    [
      // the local compose defaults (admin role of the scratch database), as `pnpm e2e:seed` runs
      'scripts/with-local-env.mjs',
      'node',
      '--conditions=@prometheus/source',
      '--import',
      'tsx',
      'apps/core/test/support/mint-vault-token.ts',
      applicantId,
    ],
    { cwd: ROOT, encoding: 'utf8', env: process.env },
  ).trim();
}

test('#t= real token (R4c M-26): redeemed once by the real route (done notice), the same link again is spent (gone notice)', async ({
  page,
  axe,
  expectHttpError,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
  const token = mintToken(student.applicantId);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await signIn(page, student.email, 'en');
  const statuses: number[] = [];
  page.on('response', (r) => {
    if (new URL(r.url()).pathname === '/api/v1/vault/upload-links/redeem') statuses.push(r.status());
  });
  await page.goto(app(`/vault/upload#t=${token}`));
  const notice = page.locator('#vaultLinkNotice');
  await expect(notice).toHaveClass(/app-notice/);
  const done = (await notice.innerText()).trim();
  expect(new URL(page.url()).hash).toBe('');
  await axe(page);
  // single use: the same link again is the caller's own spent token
  expectHttpError(410, '/api/v1/vault/upload-links/redeem');
  await page.goto(app(`/vault/upload#t=${token}`));
  await expect(notice).toHaveClass(/forgiving-helper/);
  expect((await notice.innerText()).trim()).not.toBe(done);
  expect(statuses).toEqual([200, 410]);
});

test('R4c H-3 HEALTH upload (GDPR Art. 9): a pre-arrival MEDICAL_CERTIFICATE line asks for the verbatim consent before any byte; the server refuses an upload without it (422 ART9_CONSENT_REQUIRED)', async ({
  page,
  axe,
}) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
  const resolved = student.applications.find((a) => a['status'] === 'COLLECTING_DOCS');
  const appId = String(resolved?.['id']);
  // the core's LOCAL-only dev route adds an uploadable pre-arrival health line through the blueprint's own tables (f011dcf)
  const added = await api('POST', `/api/v1/dev/applications/${appId}/health-line`, {});
  expect(added.status).toBe(200);
  const line = added.body as { checklist_item_id: string; slot_group_id: string; requirement_code: string };
  expect(line.requirement_code).toBe('MEDICAL_CERTIFICATE');
  // the server's own refusal of a health upload without the consent (the client never sends one: control below)
  const bare = await api('POST', '/api/v1/documents/upload-url', {
    token: student.token,
    body: { slot_group_id: line.slot_group_id, mime: 'application/pdf', size_bytes: SYNTHETIC_PDF.length },
  });
  expect(bare.status).toBe(422);
  expect((bare.body as { code: string }).code).toBe('ART9_CONSENT_REQUIRED');

  await signIn(page, student.email, 'en');
  await openApplications(page);
  const base = `item-${appId}-${line.checklist_item_id}`;
  const row = page.locator(`#${base}`);
  const box = page.locator(`#${base}-art9-box`);
  await expect(page.locator(`#${base}-art9`)).toContainText(
    copyString('en', 'vault.consent.art9_health_upload'),
  );
  await expect(box).not.toBeChecked();
  await axe(page);
  await box.check();
  const slotted = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/documents/upload-url');
  const chooser = page.waitForEvent('filechooser');
  await row.locator('button[id$="-pick"]').click();
  await (
    await chooser
  ).setFiles({ name: 'certificate.pdf', mimeType: 'application/pdf', buffer: SYNTHETIC_PDF });
  const answer = await slotted;
  expect(answer.status()).toBe(201);
  const sent = JSON.parse(answer.request().postData() ?? '{}') as { art9_consent?: Record<string, unknown> };
  expect(sent.art9_consent).toEqual({
    copy_key: 'vault.consent.art9_health_upload',
    copy_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    locale: 'en',
  });
  // the consent is spent by this run: the box is unticked again for the next upload
  await expect(box).not.toBeChecked({ timeout: 30_000 });
});

/** Seeds a COLLECTING_DOCS application with a MOTIVATION_LETTER line (the core's LOCAL-only `essay-line` route, cbc45b1) and signs in. */
async function essayLine(page: Page): Promise<{ readonly base: string; readonly appId: string }> {
  await page.setViewportSize({ width: 1440, height: 900 });
  const student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
  const resolved = student.applications.find((a) => a['status'] === 'COLLECTING_DOCS');
  const appId = String(resolved?.['id']);
  const added = await api('POST', `/api/v1/dev/applications/${appId}/essay-line`, {});
  expect(added.status).toBe(200);
  const line = added.body as { checklist_item_id: string; requirement_code: string };
  expect(line.requirement_code).toBe('MOTIVATION_LETTER');
  await signIn(page, student.email, 'en');
  await openApplications(page);
  return { base: `item-${appId}-${line.checklist_item_id}`, appId };
}

/** The smoke suite's real letter (tests/e2e/fixtures/smoke-t5, manifest: MOTIVATION_LETTER) through the browser's file chooser. */
async function uploadLetter(page: Page, base: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.locator(`#${base}`).locator('button[id$="-pick"]').click();
  await (
    await chooser
  ).setFiles({
    name: 'letter.pdf',
    mimeType: 'application/pdf',
    buffer: readFileSync(join(ROOT, 'tests/e2e/fixtures/smoke-t5/letter.pdf')),
  });
}

test('VALIDATED verdict: a real letter on a MOTIVATION_LETTER line goes through the pipeline to VALIDATED (tag, review offered)', async ({
  page,
  axe,
}) => {
  test.setTimeout(240_000);
  const { base } = await essayLine(page);
  const review = page.locator(`#${base}-essay`);
  await expect(review).toHaveCount(0); // control: no review before a VALIDATED draft
  await uploadLetter(page, base);
  // the real pipeline (upload-url -> the store -> confirm -> the sandbox + replayed vision): the view polls to the server's verdict
  await expect(review).toBeVisible({ timeout: 120_000 });
  await expect(page.locator(`#${base} .mono-tag-emerald`)).toBeVisible();
  await axe(page);
});

test('essay review 201: the server comments drawn as text; reopening the sheet asks again with the SAME key and gets the SAME stored review (no second review)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const { base } = await essayLine(page);
  await uploadLetter(page, base);
  const review = page.locator(`#${base}-essay`);
  await expect(review).toBeVisible({ timeout: 120_000 });
  const first = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/essay-review'));
  await review.click();
  expect((await first).status()).toBe(201);
  const sheet = page.locator('.modal-panel.modal-essay');
  await expect(sheet.locator('.essay-comment').first()).toBeVisible({ timeout: 30_000 });
  expect(await sheet.locator('.essay-comments img, .essay-comments script, .essay-comments a').count()).toBe(
    0,
  );
  await page.keyboard.press('Escape');
  const again = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/essay-review'));
  await review.click();
  const second = await again;
  // the same Idempotency-Key replays the stored answer (its 201), the same review: no second model call, no second charge
  expect([200, 201]).toContain(second.status());
  expect(((await second.json()) as { id: string }).id).toBe(
    ((await (await first).json()) as { id: string }).id,
  );
  expect(second.request().headers()['idempotency-key']).toBe(
    (await first).request().headers()['idempotency-key'],
  );
});

test('G5 Stage 8 handover ZIP: after a real document and the submission, the student prepares the archive; the download is a ZIP whose entries are exactly what the server announced (names / count only)', async ({
  page,
  axe,
}) => {
  test.setTimeout(300_000);
  const { base, appId } = await essayLine(page);
  await uploadLetter(page, base);
  await expect(page.locator(`#${base}-essay`)).toBeVisible({ timeout: 120_000 }); // the letter is VALIDATED (a real clean object)
  // Stage 6 with the remaining lines validated (support/scratch-db.ts ready-to-submit), then the student's own submission
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'support/scratch-db.ts',
      process.env['JOURNEY_PG_DATABASE'] ?? '',
      'ready-to-submit',
      appId,
    ],
    { stdio: 'pipe' },
  );
  await page.reload();
  await openApplications(page);
  const stage = `#stage-${appId}`;
  await page.locator(`${stage}-pack`).click();
  await page.locator(`${stage}-confirm-box`).check();
  const marked = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/mark-submitted'));
  await page.locator(`${stage}-submitted`).click();
  expect((await marked).status()).toBe(200);
  // Stage 8: made only by the student's click
  const card = page.locator('#handoverCard');
  await expect(card).toBeVisible({ timeout: 15_000 });
  const made = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/handover/archive',
  );
  await page.locator('#handoverPrepare').click();
  const answer = await made;
  expect(answer.status()).toBeLessThan(300);
  const archive = (await answer.json()) as { entries: number; download_url: string };
  const link = page.locator('#handoverDownload');
  await expect(link).toBeVisible();
  expect(await link.getAttribute('href')).toBe(archive.download_url);
  await axe(page);
  // the file arrives from the store and is the archive announced: a ZIP of exactly `entries` files, the letter among them
  const file = await page.request.get(archive.download_url);
  expect(file.status()).toBe(200);
  const names = zipEntryNames(new Uint8Array(await file.body()));
  expect(names).toHaveLength(archive.entries);
  // the server's own path shape (apps/core vault/domain/handover-archive.ts documentPath): `prometheus-handover-<season>/` and the
  // requirement code as a lowercase slug, never the student's file name
  expect(names.every((n) => n.startsWith('prometheus-handover-'))).toBe(true);
  expect(names.some((n) => /\/motivation-letter-[0-9a-f]{8}\.(pdf|jpg|png)$/.test(n))).toBe(true);
});

const MOCKUP_AVAILABLE = VAULT !== undefined && existsSync(join(VAULT, 'mockup', 'dashboard.html'));
const MOCKUP_PORT = 7198;
const BANDS = [
  ['view-header', '#viewApplications .view-header'],
  ['card', '#viewApplications .app-unlocked-card'],
  ['card-head', '#viewApplications .app-unlocked-card .card-section-head'],
  ['first-row', '#viewApplications .apps-checklist-ul li'],
] as const;

async function bands(page: Page, list: readonly (readonly [string, string])[]) {
  const out: Record<string, { y: number; height: number } | null> = {};
  for (const [name, selector] of list) {
    const box = await unionBox(page, [selector]);
    out[name] = box === null ? null : { y: Math.round(box.y), height: Math.round(box.height) };
  }
  return out;
}

test.describe('applications vs founder mockup', () => {
  test.skip(!MOCKUP_AVAILABLE, 'needs PROMETHEUS_VAULT_DIR (the vault holds mockup/)');
  let server: Awaited<ReturnType<typeof serveMockup>> | undefined;
  test.beforeAll(async () => {
    mkdirSync(OUT, { recursive: true });
    server = await serveMockup(MOCKUP_PORT, FONT_ASSETS, [
      ['/mockup/', join(VAULT ?? '', 'mockup')],
      ['/brand/', join(VAULT ?? '', 'brand')],
    ]);
  });
  test.afterAll(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  });

  for (const width of [1440, 390] as const) {
    test(`applications @ ${String(width)}: bands, pixel diff, card + row grammar`, async ({
      page,
      browser,
    }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
      await signIn(page, student.email, 'en');
      await openApplications(page);
      await settle(page);

      // the mockup: its own sample checkout (two boxes ticked, Pay) unlocks its Applications cards
      const mock = await mockupPage(browser, width, `http://127.0.0.1:${String(MOCKUP_PORT)}/__fonts.css`);
      await mock.emulateMedia({ reducedMotion: 'reduce' });
      // the mockup's sample profile is under 18 by default; the seeded student is an adult (the mockup's own `?minor=0` switch)
      await mock.goto(`http://127.0.0.1:${String(MOCKUP_PORT)}/mockup/dashboard.html?minor=0`);
      const tap = (id: string) => mock.evaluate((target) => document.getElementById(target)?.click(), id);
      await tap('navCheckout');
      await tap('consentTerms');
      await tap('consentWaiver');
      await tap('paySecurelyBtn');
      await expect(mock.locator('#orderPaidPanel')).toBeVisible();
      await tap('navApplications');
      await expect(mock.locator('#viewApplications .app-unlocked-card').first()).toBeVisible();
      await settle(mock);

      const summary: Record<string, unknown> = { width };
      summary['build'] = await bands(page, BANDS);
      summary['mockup'] = await bands(mock, BANDS);
      const files = {
        build: `app-applications-view-${String(width)}-build.png`,
        mockup: `app-applications-view-${String(width)}-mockup.png`,
      };
      const [a, b] = [
        await page.screenshot({ path: join(OUT, files.build) }),
        await mock.screenshot({ path: join(OUT, files.mockup) }),
      ];
      summary['diff-view'] = await pixelDiff(browser, a, b);
      keep('app', files.build, files.mockup);

      // interaction parity: the same grammar in both — card head (name + sub + emerald badge), numbered rows with a mono tag
      const grammar = async (p: Page) =>
        p.evaluate(() => {
          const card = document.querySelector('#viewApplications .app-unlocked-card');
          const row = card?.querySelector('.apps-checklist-ul li');
          return {
            headStrong: card?.querySelector('.card-section-head strong') !== null,
            sub: card?.querySelector('.card-section-head .match-uni-sub') !== null,
            badge: card?.querySelector('.card-section-head .mono-tag-emerald') !== null,
            rowNumbered: /^1\. /.test(row?.textContent?.trim() ?? ''),
            rowTag: row?.querySelector('[class^="mono-tag-"]') !== null,
          };
        });
      summary['grammar'] = { build: await grammar(page), mockup: await grammar(mock) };
      const file = `app-applications-${String(width)}-summary.json`;
      writeFileSync(join(OUT, file), `${JSON.stringify(summary, null, 2)}\n`);
      keep('app', file);
      mkdirSync(KEEP, { recursive: true });
      await mock.context().close();

      const g = summary['grammar'] as { build: unknown; mockup: unknown };
      expect(g.build).toEqual(g.mockup);
      const build = summary['build'] as Record<string, { height: number } | null>;
      const mockup = summary['mockup'] as Record<string, { height: number } | null>;
      for (const band of ['view-header', 'card', 'card-head', 'first-row'])
        expect(build[band] === null, `${band} presence`).toBe(mockup[band] === null);
      // the view header carries the same slots (kicker, title, the Scenario A button): same height
      expect(build['view-header']?.height).toBe(mockup['view-header']?.height);
    });
  }
});
