// ENG-T7 M-B2: the Stage 1 intake (`/intake`, port of vault mockup/call.*) through the REAL local stack: the Caddy edge serving the
// local-adapter build of apps/web-app, a real apps/core on a scratch database (AI_MODE=replay: the chat turns are served from the
// committed intake-eval cassettes, never a live vendor), Mailpit for the sign-in code. Voice runs on the local VoiceClientPort stand-in
// and ElevenLabs' signed post-call webhook (support/voice-post-call.ts, as `pnpm e2e:seed` does). Every test runs under the ADR-S-T7-16
// auto-guard (console / page errors, CSP violations, off-origin requests, client storage incl. after unload; the one session cookie).
//   needs: playwright.journey.config.ts header (edge up with EDGE_WEB_APP_DIST, core with the edge origins, the catalogue seeded by
//   `pnpm e2e:seed`), CORE_HTTP_PORT = the scratch core's port; PROMETHEUS_VAULT_DIR for the mockup comparison.
import { copySha256 } from '@prometheus/copy';
import { copyString, renderCopyString } from '@prometheus/copy/strings';
import type { Browser, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOST, originUrl } from '../../support/edge.ts';
import { serverEventsOf } from '../../support/telemetry-stream.ts';
import { seedPaidStudent } from '../../support/apps-seed.ts';
import { expect, test } from '../../support/guard.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';
import { OUT, keep, mockupPage, pixelDiff, serveMockup, settle } from '../../support/mockup-compare.ts';

type Locale = 'az' | 'ru' | 'en';
const LOCALES: readonly Locale[] = ['az', 'ru', 'en'];
const WIDTHS = [390, 768, 1440] as const;
const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const SHOTS = 'test-results/intake-journey';
const HERE = import.meta.dirname;
const ROOT = join(HERE, '../../../..');
const FONT_ASSETS = join(ROOT, 'apps/web-public/dist/client/_astro');

/** The studio copy the journey drives by (apps/web-app/src/intake/copy.ts) and the mockup's own (mockup/call-copy.ts). */
const START = { en: 'Start the call', az: 'Zəngə başla', ru: 'Начать звонок' } as const;
const GATE_FINISH = { en: 'Open my portal', az: 'Portalımı aç', ru: 'Открыть мой портал' } as const;

// the intake-eval corpus (ENG-T4 Q6, vendored in apps/core): a first turn from an empty profile is served by a committed cassette
interface EvalCase {
  readonly id: string;
  readonly locale: Locale;
  readonly user_turns: readonly string[];
}
const CORPUS = JSON.parse(
  readFileSync(join(ROOT, 'apps/core/test/fixtures/eval-intake-chat-30.json'), 'utf8'),
) as { readonly cases: readonly EvalCase[] };
const TURN: Readonly<Record<Locale, string>> = {
  en: 'en-02-wut-bsc-power-golden',
  az: 'az-02-ada-msc-100-emi',
  ru: 'ru-01-ru-sector-attestat-poland',
};
const firstTurn = (locale: Locale): string => {
  const found = CORPUS.cases.find((c) => c.id === TURN[locale]);
  if (found === undefined) throw new Error(`corpus case ${TURN[locale]} missing`);
  return found.user_turns[0] ?? '';
};

test.use({ appSession: HOST.app });
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}` });
});

const app = (path: string): string => originUrl('app', path);

/** The newest sign-in code mailed to `email` (only mail sent at or after `after`: a seeded student already has an older one). */
async function otpFor(email: string, after = 0): Promise<string> {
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

async function quiet(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity),
  );
}

async function expectLayout(page: Page): Promise<void> {
  await quiet(page);
  expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
  const perViewport = await countPrimaryCtasPerViewport(page);
  expect(
    Math.max(...perViewport),
    `Ember CTAs per viewport ${JSON.stringify(perViewport)}`,
  ).toBeLessThanOrEqual(1);
}

/**
 * A new student from the landing's intake entry: `/start` (voice) or `/start?intake=chat`, the e-mail code, the Profile Gate (adult,
 * AZ), and the gate lands in `/intake` in the mode the entry chose.
 */
/** A new student through the real sign-up and Profile Gate; returns the applicant id the e-mail verification answered. */
async function newStudent(
  page: Page,
  locale: Locale,
  mode: 'voice' | 'chat',
  country = 'AZ',
): Promise<string> {
  const email = `journey.${randomUUID().slice(0, 12)}@example.test`;
  await page.goto(app(`/start?lang=${locale}${mode === 'chat' ? '&intake=chat' : ''}`));
  await page.locator('#signInEmail').fill(email);
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('#signInCode')).toBeVisible();
  await page.locator('#signInCode').fill(await otpFor(email));
  const verified = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/auth/email/verify',
  );
  await page.locator('.pm-email-form button[type="submit"]').click();
  const applicantId = ((await (await verified).json()) as { applicant_id: string }).applicant_id;
  await expect(page).toHaveURL(app('/welcome'));
  await page.locator('#gateName').fill('Aysel Mammadova');
  await page.locator('#gateDob').fill('2000-01-01');
  await page.locator('#gateDob').press('Enter');
  await page.locator('#gateCitizenship').selectOption(country);
  await page.locator('#gateResidence').selectOption(country);
  await page.locator('#gateResidence').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  for (const id of ['#gateConsentTerms', '#gateConsentNonEu']) await page.locator(id).check();
  await page.getByRole('button', { name: GATE_FINISH[locale] }).click();
  await expect(page).toHaveURL(app(mode === 'chat' ? '/intake?intake=chat' : '/intake'));
  await expect(page.locator('.pm-call')).toHaveAttribute('data-channel', mode);
  return applicantId;
}

/** The voice intake start request of this page (`POST /intake/sessions`, modality VOICE), as sent. */
function voiceStart(page: Page): Promise<Record<string, unknown>> {
  return page
    .waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/intake/sessions')
    .then((r) => JSON.parse(r.postData() ?? '{}') as Record<string, unknown>);
}

/** Opens the stage's ledger row editor (keyboard), fills the empty fields of stage 05, saves (Enter). */
async function completeGoals(page: Page): Promise<void> {
  const edit = page.locator('.ledger-row').nth(4).locator('.ledger-edit-btn');
  await edit.focus();
  await page.keyboard.press('Enter');
  const field = (key: string) => page.locator(`#ledger-${key}`);
  await expect(field('target_season'))
    .toBeFocused({ timeout: 2000 })
    .catch(() => undefined);
  for (const [key, text] of [
    ['target_season', '2027-FALL'],
    ['target_fields', 'Computer Science'],
  ] as const)
    if ((await field(key).inputValue()) === '') {
      await field(key).focus();
      await page.keyboard.type(text);
    }
  for (const [key, value] of [
    ['open_to_scholarships', 'true'],
    ['household_income_under_25k_eur', 'NO'],
  ] as const)
    if ((await field(key).inputValue()) === '') await field(key).selectOption(value);
  await field('target_season').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.ledger-editor')).toHaveCount(0);
  await expect(page.locator('.ledger-row').nth(4).locator('.edited-badge')).toBeVisible();
}

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test(`silent chat ${locale} @ ${String(width)}: start, turn (replay), end, edit, refused + accepted completion, matches, portal`, async ({
      page,
      axe,
      expectHttpError,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const telemetry: string[] = [];
      page.on('request', (r) => {
        if (r.url().includes('/api/v1/telemetry/events')) telemetry.push(r.postData() ?? '');
      });
      const applicantId = await newStudent(page, locale, 'chat');

      // before any session: the COPY-U1 chat disclosure is in front of the person, verbatim
      await expect(page.locator('.meta-art50')).toHaveText(copyString(locale, 'intake.chat.ai_banner'));
      await expect(page.locator('.meta-audio-toggle')).toHaveCount(0);
      await expect(page.locator('#chatInput')).toBeFocused();
      await expectLayout(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/chat-idle-${locale}-${String(width)}.png`, fullPage: true });

      // keyboard only: type, Enter
      await page.keyboard.type(firstTurn(locale));
      await page.keyboard.press('Enter');
      const agent = page.locator('.chat-msg.is-agent .chat-bubble');
      await expect(agent.first()).toHaveText(
        renderCopyString(locale, 'intake.chat.opening_line', { first_name: 'Aysel' }, { escape: 'none' }),
      );
      await expect(agent).toHaveCount(2, { timeout: 15_000 });
      await expect(page.locator('.chat-msg.is-student .chat-capture-chip')).toBeVisible();
      await expect(page.locator('.rail-counter').first()).not.toHaveText('02 / 07 · 29%');
      await expectLayout(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/chat-live-${locale}-${String(width)}.png`, fullPage: true });

      // End & Review (keyboard)
      await page.locator('.chat-footer-bar .dock-btn-end').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#summaryTitle')).toBeFocused();
      await expect(page.locator('.pm-call')).toHaveAttribute('data-phase', 'summary');

      // the server refuses an incomplete profile (422, target fields missing): shown, nothing guessed
      expectHttpError(422, /\/api\/v1\/intake\/sessions\/[^/]+\/complete$/);
      await page.locator('#confirmProfileBtn').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('.summary-notice-amber[role="alert"]')).toBeVisible();
      await expect(page.locator('.pm-call')).toHaveAttribute('data-phase', 'summary');
      await quiet(page);
      await axe(page);

      await completeGoals(page);
      await page.locator('#confirmProfileBtn').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#matchReadyPanel')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('#confirmProfileBtn')).toHaveAttribute('aria-disabled', 'true');
      // G5 (M-D item 3): the browser intake's server-authoritative completion, by its real name
      await expect
        .poll(() => serverEventsOf(applicantId).includes('intake_completed'), { timeout: 20_000 })
        .toBe(true);
      // the summary's <FeedbackWhisper /> is NOT offered here: the server's sacred path suppresses every rating before a first payment
      // (fb/domain/sacred-path.ts PRE_PAID); the paid student's test below proves it
      await expect(page.locator('#feedbackWhisper')).toHaveCount(0);
      await expectLayout(page);
      await axe(page);
      await page.screenshot({
        path: `${SHOTS}/chat-completed-${locale}-${String(width)}.png`,
        fullPage: true,
      });

      // intake_started once, mode only: no transcript text ever reaches telemetry
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.locator('.match-portal-link').focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(app('/'));
      const sent = telemetry.join('\n');
      const started = sent.match(/"intake_started"/g)?.length ?? 0;
      expect(started).toBeLessThanOrEqual(1);
      expect(sent).not.toContain(firstTurn(locale).slice(0, 24));
    });
  }
}

test.describe('voice (local VoiceClientPort + signed post-call)', () => {
  test.use({ permissions: ['microphone'] });

  test('docs/11 the summary <FeedbackWhisper /> for a PAID student (before a payment the sacred path suppresses it: PRE_PAID), negative path: one code-only POST /feedback, 201, no free text', async ({
    page,
    axe,
  }) => {
    test.setTimeout(180_000);
    const student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app('/sign-in?lang=en'));
    const after = Date.now() - 1000;
    await page.locator('#signInEmail').fill(student.email);
    await page.locator('.pm-email-form button[type="submit"]').click();
    await expect(page.locator('#signInCode')).toBeVisible();
    await page.locator('#signInCode').fill(await otpFor(student.email, after));
    await page.locator('.pm-email-form button[type="submit"]').click();
    await expect(page).not.toHaveURL(/\/sign-in/, { timeout: 15_000 });
    // a new intake of the paid student (the server allows it: only the daily session cap applies), by voice: the local VoiceClientPort
    // and the vendor's signed post-call need no model answer (the recorded chat assistant has none for this student's conversation)
    const minted = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/intake/sessions',
    );
    await page.goto(app('/intake'));
    await expect(page.locator('.pm-call')).toHaveAttribute('data-channel', 'voice');
    await page.getByRole('button', { name: new RegExp(START.en) }).click();
    const token = ((await (await minted).json()) as { conversation_token: string }).conversation_token;
    await expect(page.locator('.live-status-pill')).toContainText('LISTENING', { timeout: 10_000 });
    execFileSync(
      process.execPath,
      ['--conditions=@prometheus/source', '--import', 'tsx', 'support/voice-post-call.ts', token],
      { stdio: 'pipe', env: process.env },
    );
    const eligibility = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/feedback/eligibility',
    );
    await page.locator('#voiceDock .dock-btn-end').click();
    await expect(page.locator('.pm-call')).toHaveAttribute('data-phase', 'summary');
    expect(((await (await eligibility).json()) as { eligible: unknown }).eligible).toBe(true);
    // docs/11 the summary's <FeedbackWhisper /> (offered by the server's eligibility answer), negative path: "something was off", one
    // reason chip, Send: exactly ONE POST /feedback, 201, carrying the signed prompt, DOWN and reason CODES only (no free text, no comment)
    const whisper = page.locator('#feedbackWhisper');
    await expect(whisper).toBeVisible({ timeout: 10_000 });
    const feedbackPosts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/feedback')
        feedbackPosts.push(r.postData() ?? '');
    });
    await whisper.locator('.fw-pill').nth(1).click();
    await whisper.locator('.fw-chip').first().click();
    const feedbackAnswer = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/feedback',
    );
    await whisper.locator('.fw-submit-btn').click();
    expect((await feedbackAnswer).status()).toBe(201);
    await expect(whisper.locator('.fw-saved')).toBeVisible();
    expect(feedbackPosts).toHaveLength(1);
    const feedback = JSON.parse(feedbackPosts[0] ?? '{}') as Record<string, unknown>;
    expect(Object.keys(feedback).sort()).toEqual(['prompt', 'reason_codes', 'route', 'sentiment']);
    expect(feedback['sentiment']).toBe('DOWN');
    expect(feedback['reason_codes']).toEqual([expect.stringMatching(/^[A-Z0-9_]+$/)]);
    expect(feedback['route']).toEqual(expect.stringMatching(/^\/[^?#]*$/));
    await axe(page);
  });

  for (const width of [1440, 390] as const) {
    test(`voice en @ ${String(width)}: start, AI speaking -> listening, mute, end, post-call fills the review, complete`, async ({
      page,
      axe,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const applicantId = await newStudent(page, 'en', 'voice');
      await expect(page.locator('.meta-art50')).toHaveText(copyString('en', 'intake.voice.ai_banner'));
      await expect(page.locator('.live-status-pill')).toContainText('READY');
      await expectLayout(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/voice-idle-en-${String(width)}.png`, fullPage: true });

      // R4b M-17: every text an announced live region takes during the call (role status / alert, aria-live polite / assertive)
      await page.evaluate(() => {
        const seen = new WeakMap<Element, string>();
        const announced: string[] = [];
        (window as unknown as { announced: string[] }).announced = announced;
        new MutationObserver(() => {
          for (const el of document.querySelectorAll(
            '[role="status"],[role="alert"],[aria-live="polite"],[aria-live="assertive"]',
          )) {
            const text = (el.textContent ?? '').trim();
            // a live region inside a region switched off or a hidden subtree is never spoken
            const silenced = el.parentElement?.closest('[aria-live="off"]') ?? null;
            const quiet =
              el.closest('[hidden]') !== null || (silenced !== null && el.getAttribute('aria-live') === null);
            if (text !== '' && !quiet && el.getAttribute('aria-live') !== 'off' && seen.get(el) !== text) {
              seen.set(el, text);
              announced.push(text);
            }
          }
        }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      });
      const minted = page.waitForResponse(
        (r) => r.url().endsWith('/api/v1/intake/sessions') && r.request().method() === 'POST',
      );
      const start = page.getByRole('button', { name: new RegExp(START.en) });
      await start.focus();
      await page.keyboard.press('Enter');
      const token = ((await (await minted).json()) as { conversation_token: string }).conversation_token;
      await expect(page.locator('.live-status-pill')).toContainText('SPEAKING');
      await expect(page.locator('.caption-current')).toHaveText(
        renderCopyString('en', 'intake.voice.opening_line', { first_name: 'Aysel' }, { escape: 'none' }),
      );
      await expect(page.locator('.voice-orb-wrap')).toHaveAttribute('data-orb-state', 'ai-speaking');
      await expect(page.locator('.live-status-pill')).toContainText('LISTENING', { timeout: 5000 });
      await expect(page.locator('.topbar-timer')).not.toHaveText('00:00 / 08:00', { timeout: 3000 });
      // the speaking -> listening flip and the agent's spoken line are not announced; the connection is, once
      const announced = await page.evaluate(() => (window as unknown as { announced: string[] }).announced);
      expect(
        announced.filter((t) => /SPEAKING|LISTENING|CAPTURING/.test(t)),
        'orb flips announced',
      ).toEqual([]);
      expect(
        announced.filter((t) => t.includes('Aysel')),
        'agent line read over the agent',
      ).toEqual([]);
      expect(announced.filter((t) => t === 'Call connected')).toHaveLength(1);
      await expectLayout(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/voice-live-en-${String(width)}.png`, fullPage: true });

      // mute by keyboard
      const mute = page.locator('#voiceDock .dock-btn').first();
      await mute.focus();
      await page.keyboard.press('Enter');
      await expect(mute).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('.voice-orb-wrap')).toHaveAttribute('data-orb-state', 'muted');
      await page.keyboard.press('Enter');
      await expect(mute).toHaveAttribute('aria-pressed', 'false');

      // the vendor's signed post-call (what ElevenLabs sends when the call ends)
      execFileSync(
        process.execPath,
        ['--conditions=@prometheus/source', '--import', 'tsx', 'support/voice-post-call.ts', token],
        { stdio: 'pipe', env: process.env },
      );
      await page.locator('#voiceDock .dock-btn-end').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#summaryTitle')).toBeFocused();
      // the review reads the profile the post-call wrote (stage 02 captured)
      await expect(page.locator('.ledger-row').nth(1).locator('.ledger-summary-line')).not.toHaveText(
        'Not added yet',
        { timeout: 10_000 },
      );
      // a finished call cannot be re-joined: no "Return to call"
      await expect(page.locator('.btn-ghost-action')).toHaveCount(0);
      await expectLayout(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/voice-summary-en-${String(width)}.png`, fullPage: true });
      await page.locator('#confirmProfileBtn').click();
      await expect(page.locator('#matchReadyPanel')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.match-preview-row').first()).toBeVisible();
      await axe(page);
      await expect
        .poll(() => serverEventsOf(applicantId).includes('intake_completed'), { timeout: 20_000 })
        .toBe(true);
    });
  }

  test('G5 UZ: no audio-save switch is drawn, the AI banner is shown and the voice call starts with store_audio false (control: an AZ student is offered the switch)', async ({
    page,
    browser,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await newStudent(page, 'en', 'voice', 'UZ');
    await expect(page.locator('.meta-art50')).toHaveText(copyString('en', 'intake.voice.ai_banner'));
    await expect(page.locator('#storeAudioLabel')).toHaveCount(0);
    await expect(page.getByRole('switch')).toHaveCount(0);
    const started = voiceStart(page);
    const start = page.getByRole('button', { name: new RegExp(START.en) });
    await start.focus();
    await page.keyboard.press('Enter');
    const body = await started;
    expect(body['store_audio']).toBe(false);
    expect(body['disclosure_copy_sha256']).toBe(copySha256('en', 'intake.voice.ai_banner'));
    await expect(page.locator('.live-status-pill')).toContainText('LISTENING', { timeout: 5000 });
    // control: an AZ student (another tab) is offered the switch
    const other = await browser.newContext();
    try {
      const az = await other.newPage();
      await az.setViewportSize({ width: 1440, height: 900 });
      await newStudent(az, 'en', 'voice', 'AZ');
      await expect(az.locator('#storeAudioLabel')).toBeVisible();
      await expect(az.getByRole('switch')).toHaveCount(1);
    } finally {
      await other.close();
    }
  });

  test('microphone refused: no session is minted; the designed fallback switches to silent chat', async ({
    page,
    axe,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const mints: string[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/api/v1/intake/sessions') && r.method() === 'POST') mints.push(r.url());
    });
    await page.addInitScript(() => {
      // the person refuses the browser's microphone prompt (documents without a media API, e.g. the initial about:blank, are skipped)
      if (navigator.mediaDevices !== undefined)
        navigator.mediaDevices.getUserMedia = () =>
          Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
    });
    await newStudent(page, 'en', 'voice');
    await page.getByRole('button', { name: new RegExp(START.en) }).click();
    const banner = page.locator('.webview-banner-dark[role="alert"]');
    await expect(banner).toBeVisible();
    expect(mints).toEqual([]);
    await axe(page);
    await page.screenshot({ path: `${SHOTS}/voice-mic-blocked-en-1440.png`, fullPage: true });
    await banner.getByRole('button').click();
    await expect(page.locator('.pm-call')).toHaveAttribute('data-channel', 'chat');
    await expect(page.locator('.meta-art50')).toHaveText(copyString('en', 'intake.chat.ai_banner'));
  });

  test('reduced motion: the orb and pill animations are reduced to a single near-zero run', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await newStudent(page, 'en', 'voice');
    const running = await page.evaluate(
      () =>
        document
          .getAnimations()
          .filter((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations === Infinity)
          .length,
    );
    expect(running).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The intake next to the founder mockup (vault mockup/call.html, read-only), 1440 + 390, in matching states.
// ---------------------------------------------------------------------------------------------------------------------------------

const MOCKUP_AVAILABLE = VAULT !== undefined && existsSync(join(VAULT, 'mockup', 'call.html'));
const MOCKUP_PORT = 7195;
const BANDS: readonly (readonly [string, string])[] = [
  ['topbar', '.call-topbar'],
  ['rail', '.floating-progress'],
  ['mobile-rail', '.mobile-rail-bar'],
  ['status-pill', '.live-status-pill'],
  ['orb', '.orb-arena'],
  ['captions', '.captions-stage'],
  ['dock', '.voice-dock'],
  ['whisper', '.live-meta-whisper'],
  ['chat-transcript', '.chat-transcript'],
  ['chat-composer', '.chat-composer'],
  ['summary-header', '.summary-header'],
  ['ledger', '.ledger-card'],
  ['cta-row', '.summary-cta-row'],
  ['match-panel', '.match-ready-panel'],
];

type Boxes = Record<string, { x: number; y: number; width: number; height: number } | null>;
const boxes = (page: Page): Promise<Boxes> =>
  page.evaluate((bands) => {
    const out: Boxes = {};
    for (const [name, selector] of bands) {
      const r = document.querySelector(selector)?.getBoundingClientRect();
      out[name] =
        r === undefined || r.width === 0
          ? null
          : {
              x: Math.round(r.x),
              y: Math.round(r.y),
              width: Math.round(r.width),
              height: Math.round(r.height),
            };
    }
    return out;
  }, BANDS);

test.describe('intake vs founder mockup (call.html)', () => {
  test.skip(!MOCKUP_AVAILABLE, 'needs PROMETHEUS_VAULT_DIR (the vault holds mockup/)');
  test.use({ permissions: ['microphone'] });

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

  async function mockup(browser: Browser, width: number): Promise<Page> {
    const page = await mockupPage(browser, width, `http://127.0.0.1:${String(MOCKUP_PORT)}/__fonts.css`);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // the mockup's confirm navigates to dashboard.html: held, so the completed state stays on screen
    await page.route('**/dashboard.html**', (route) => route.fulfill({ status: 204 }));
    await page.goto(`http://127.0.0.1:${String(MOCKUP_PORT)}/mockup/call.html`);
    await settle(page);
    return page;
  }

  for (const width of [1440, 390] as const) {
    test(`call @ ${String(width)}: idle, live voice, chat mode, summary, completed — bands, pixel diff, state parity`, async ({
      page,
      browser,
    }) => {
      test.setTimeout(240_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await newStudent(page, 'en', 'voice');
      const mock = await mockup(browser, width);
      const summary: Record<string, unknown> = { width };
      const pair = async (state: string): Promise<void> => {
        await settle(page);
        await settle(mock);
        const names = {
          build: `call-${String(width)}-${state}-build.png`,
          mockup: `call-${String(width)}-${state}-mockup.png`,
        };
        const [b, m] = [
          await page.screenshot({ path: join(OUT, names.build) }),
          await mock.screenshot({ path: join(OUT, names.mockup) }),
        ];
        const attrs = (p: Page) =>
          p.evaluate(() => {
            const root = document.querySelector('.pm-call') ?? document.body;
            return { phase: root.getAttribute('data-phase'), channel: root.getAttribute('data-channel') };
          });
        summary[state] = {
          build: await boxes(page),
          mockup: await boxes(mock),
          state: { build: await attrs(page), mockup: await attrs(mock) },
          diff: await pixelDiff(browser, b, m),
        };
        keep('call', names.build, names.mockup);
      };

      // idle (the build's pre-call state, disclosure first) vs the mockup's boot (it has no pre-call state)
      await pair('idle');
      // live voice: the local stand-in speaks and listens; the mockup's scripted question
      await page.getByRole('button', { name: new RegExp(START.en) }).click();
      await expect(page.locator('.live-status-pill')).toContainText('LISTENING', { timeout: 5000 });
      await pair('live-voice');
      // chat mode: both through the topbar switch (the build ends the call first, as designed)
      await page.locator('#topbarModeToggle').click();
      await mock.locator('#topbarModeToggle').click();
      await expect(page.locator('.pm-call')).toHaveAttribute('data-channel', 'chat');
      // N-2: the one turn reaches the server once (POST …/messages), whatever the DOM shows
      const turnPosts: string[] = [];
      page.on('request', (r) => {
        if (
          r.method() === 'POST' &&
          /\/api\/v1\/intake\/sessions\/[^/]+\/messages$/.test(new URL(r.url()).pathname)
        )
          turnPosts.push(r.url());
      });
      await page.locator('#chatInput').fill(firstTurn('en'));
      await page.locator('#chatInput').press('Enter');
      // the steady state, not a transient count (asserting "2 agent messages" matched only the moment between the chat opening and the
      // reply, and missed it when a fast reply landed at once): the call's spoken greeting and the chat session's opening line
      // (intake.chat.opening_line) precede the student's one turn, and exactly ONE answer follows it: no duplicate, no double-send
      const turns = () =>
        page.locator('.chat-msg').evaluateAll((all) => {
          const roles = all.map((el) => (el.classList.contains('is-student') ? 'student' : 'agent'));
          return {
            agentsBefore: roles.slice(0, Math.max(0, roles.lastIndexOf('student'))).length,
            students: roles.filter((r) => r === 'student').length,
            repliesAfter:
              roles.lastIndexOf('student') < 0 ? 0 : roles.length - 1 - roles.lastIndexOf('student'),
          };
        });
      await expect
        .poll(turns, { timeout: 15_000 })
        .toEqual({ agentsBefore: 2, students: 1, repliesAfter: 1 });
      // and it stays so (a late second answer to the one turn would be a double-send)
      await page.waitForTimeout(1500);
      expect(await turns()).toEqual({ agentsBefore: 2, students: 1, repliesAfter: 1 });
      expect(turnPosts).toHaveLength(1);
      await pair('chat');
      // summary
      await page.locator('.chat-footer-bar .dock-btn-end').click();
      await mock.locator('#chatEndBtn').click();
      await expect(page.locator('#summaryTitle')).toBeVisible();
      await pair('summary');
      // completed
      await completeGoals(page);
      await page.locator('#confirmProfileBtn').click();
      await expect(page.locator('#matchReadyPanel')).toBeVisible({ timeout: 15_000 });
      await mock.locator('#confirmProfileBtn').click();
      await pair('completed');
      writeFileSync(join(OUT, `call-${String(width)}-summary.json`), `${JSON.stringify(summary, null, 2)}\n`);
      keep('call', `call-${String(width)}-summary.json`);
      await mock.context().close();

      // the frame is the mockup's: topbar, rail and dock geometry (the rail's HEIGHT follows the real captured rows: 01 and 07 come
      // from the account and carry their values, the mockup boots with none captured, so only its position and width are compared)
      const live = summary['live-voice'] as { build: Boxes; mockup: Boxes };
      for (const band of ['topbar', 'rail', 'mobile-rail', 'dock'] as const) {
        const [b, m] = [live.build[band] ?? null, live.mockup[band] ?? null];
        expect(b === null, `${band} presence`).toBe(m === null);
        if (b !== null && m !== null) {
          if (band !== 'rail') expect(Math.abs(b.height - m.height), `${band} height`).toBeLessThanOrEqual(2);
          if (band === 'dock') {
            // during a live call the dock has no scripted "Answer" button (the agent detects turns): same height, same centre
            expect(Math.abs(b.x + b.width / 2 - (m.x + m.width / 2)), 'dock centre').toBeLessThanOrEqual(2);
            continue;
          }
          expect(Math.abs(b.width - m.width), `${band} width`).toBeLessThanOrEqual(2);
          expect(Math.abs(b.x - m.x), `${band} x`).toBeLessThanOrEqual(2);
        }
      }
      for (const state of ['chat', 'summary', 'completed'] as const) {
        const s = summary[state] as { state: { build: unknown; mockup: unknown } };
        expect(s.state.build, state).toEqual(s.state.mockup);
      }
    });
  }
});
