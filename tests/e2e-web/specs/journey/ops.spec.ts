// ENG-T7 M-C1: the back-office (ops.) through the REAL local stack: the Caddy edge serving apps/web-ops/dist, the built ops-api
// (apps/core/dist/ops-server.js) on a scratch database, admins and passkeys created ONLY by the provisioning CLI (support/ops-stack.ts), the
// passkey made in Chromium's CDP virtual authenticator by the app's own enrolment page, and every sign-in a real WebAuthn ceremony.
//   per role (the five docs/08 roles, default capability sets): enrol -> sign in -> the role's rail -> a route its role lacks (the page's 403
//   or the server's 403) -> the module it lands on, axe, 1440/1024, no overflow, <= 1 Ember per viewport -> sign out; under the auto-guard
//   (zero storage, only __Host-ops_session, nothing off-origin, no CSP report);
//   SUPER_ADMIN also: a safe-slot experiment started through the audit modal; a session that ends server-side returns to the sign-in card;
//   keyboard: the waterfall drawer opens and closes by keyboard and gives focus back;
//   mockup comparison @ 1440: header, rail and ribbon bands and pixels vs vault mockup/intelligence.html, kept as ops-* pairs.
//   needs: playwright.journey.config.ts project ops-journey (its header), JOURNEY_PG_DATABASE=<scratch *_it>, PROMETHEUS_VAULT_DIR.
import type { Page } from '@playwright/test';
import { join } from 'node:path';
import { HOST, originUrl } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';
import {
  OUT,
  keep,
  mockupPage,
  pixelDiff,
  serveMockup,
  settle,
  unionBox,
} from '../../support/mockup-compare.ts';
import { createAdmin, enrollStart, suspendAdmin } from '../../support/ops-stack.ts';

const ROOT = join(import.meta.dirname, '../../../..');
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const ops = (path: string): string => originUrl('ops', path);
const RUN = Date.now().toString(36);

type Role = 'SUPER_ADMIN' | 'OPS_MANAGER' | 'WIKI_EDITOR' | 'STUDENT_SUPPORT' | 'FINANCE_ANALYST';

/** What each role's rail offers (docs/08 section 2 defaults as seeded by ops.role_permission), the module `/` lands on, and one refusal. */
const ROLES: Readonly<
  Record<
    Role,
    {
      readonly rail: readonly string[];
      readonly lands: '/m1' | '/m2';
      readonly forbiddenPage?: '/m8';
      readonly forbiddenApi: string;
    }
  >
> = {
  SUPER_ADMIN: {
    rail: ['01', '02', '03', '04', '05', '06', '07', '08'],
    lands: '/m1',
    forbiddenApi: '/api/v1/admin/observatory/export-raw',
  },
  OPS_MANAGER: {
    rail: ['01', '02', '03', '04', '05', '06', '07', '08'],
    lands: '/m1',
    forbiddenApi: '/api/v1/admin/role-permissions',
  },
  WIKI_EDITOR: {
    rail: ['01', '02', '04', '07'],
    lands: '/m1',
    forbiddenPage: '/m8',
    forbiddenApi: '/api/v1/admin/observatory/waterfall?days=14',
  },
  STUDENT_SUPPORT: {
    // 06 for the refund REQUEST Student Support holds (docs/08 "Request Only"): its Module 6 shows the order actions only
    rail: ['01', '02', '03', '05', '06', '07', '08'],
    lands: '/m1',
    forbiddenApi: '/api/v1/admin/role-permissions',
  },
  FINANCE_ANALYST: { rail: ['02', '06', '07', '08'], lands: '/m2', forbiddenApi: '/api/v1/admin/applicants' },
};

test.use({ appSession: HOST.ops });
test.describe.configure({ mode: 'serial' });
// one client address per test: the ops-api throttles the login ceremony per IP (CLIENT_IP_HEADER=cf-connecting-ip on the local stack)
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}` });
});

/** A CDP virtual authenticator (internal, resident keys, user verification): the operator's platform passkey. */
async function addAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

/** Seeds an admin of `role` with the CLI and enrols its passkey through the app's /enrol page; returns its e-mail. */
async function enrolAdmin(page: Page, role: Role, tag = 'nav'): Promise<string> {
  const email = `journey-${role.toLowerCase()}-${tag}-${RUN}@ops.example.test`;
  createAdmin(email, role);
  const start = enrollStart(email);
  await page.goto(ops('/enrol'));
  await page.getByLabel('CREATION OPTIONS (STATE FILE)').fill(start.text);
  // R5a M-4: the page names the account the passkey is for and waits for the operator's confirmation
  const create = page.getByRole('button', { name: 'Create passkey →' });
  await expect(page.getByTestId('enrol-summary')).toContainText(email);
  await expect(create).toBeDisabled();
  await page.getByLabel(/THIS IS MY ACCOUNT/).check();
  await create.click();
  const response = page.getByLabel('REGISTRATION RESPONSE (FOR enroll-finish)');
  await expect(response).toBeVisible();
  start.finish(await response.inputValue());
  return email;
}

/** Before a session the shell's first GET /me is the 401 that shows the sign-in card: declared, not swallowed. */
async function signIn(page: Page, expectHttpError: (status: number, target: RegExp) => void): Promise<void> {
  expectHttpError(401, /\/api\/v1\/admin\/me$/);
  await page.goto(ops('/'));
  await page.getByRole('button', { name: 'Sign in with passkey →' }).click();
  await expect(page.getByRole('complementary', { name: 'Backoffice Modules' })).toBeVisible();
}

async function railNumbers(page: Page): Promise<string[]> {
  return page.getByRole('complementary', { name: 'Backoffice Modules' }).locator('.rail-num').allInnerTexts();
}

async function gates(page: Page, axe: (page: Page) => Promise<void>): Promise<void> {
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await overflowX(page), `no horizontal overflow @${String(width)}`).toBeLessThanOrEqual(0);
    expect(
      Math.max(...(await countPrimaryCtasPerViewport(page))),
      `<= 1 Ember @${String(width)}`,
    ).toBeLessThanOrEqual(1);
    await axe(page);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

for (const role of Object.keys(ROLES) as Role[]) {
  test(`${role}: enrol, passkey sign-in, role rail, refusal, module gates, sign out`, async ({
    page,
    axe,
    expectHttpError,
  }) => {
    const expected = ROLES[role];
    await addAuthenticator(page);
    await enrolAdmin(page, role);
    await signIn(page, expectHttpError);
    await expect(page).toHaveURL(ops(expected.lands));
    await expect(page.locator('.studio-header')).toContainText(`${role} · WEBAUTHN`);
    expect(await railNumbers(page)).toEqual(expected.rail);

    // M1 is home for every role with the inbox (docs/08): the server's counts and its role-scoped inbox
    if (expected.lands === '/m1') {
      await expect(
        page.getByRole('heading', { level: 1, name: 'Command Center & Discrepancy Inbox' }),
      ).toBeVisible();
      await expect(page.getByTestId('inbox-pulse')).toBeVisible();
      await expect(page.getByTestId('inbox-table').or(page.getByTestId('inbox-empty'))).toBeVisible();
      await gates(page, axe);
      await page.getByRole('link', { name: /AI Telemetry/ }).click();
    }
    // M2 with the role's own projection: STATUS_ONLY reads no cost, FULL roles read the daily burn
    await expect(page.getByRole('heading', { level: 1, name: 'AI Telemetry & Burn' })).toBeVisible();
    await expect(page.getByTestId('breaker-table').or(page.getByText(/No breaker is part/))).toBeVisible();
    if (role === 'STUDENT_SUPPORT' || role === 'WIKI_EDITOR')
      await expect(page.getByTestId('cost-restricted')).toBeVisible();
    await gates(page, axe);

    // the Looking Glass with the role's own disclosure: FULL roles see the stream, every other role is told it is restricted (lock L8)
    await page.getByRole('link', { name: /Experience Looking Glass/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Experience Looking Glass' })).toBeVisible();
    const full = role === 'SUPER_ADMIN' || role === 'OPS_MANAGER';
    // the drawn head pill (R5a H-3R); the role's disclosure shows as the stream or its restriction
    await expect(page.getByTestId('m7-head-pill')).toContainText('ZERO AUDIO DEFAULT');
    await expect(page.getByTestId('pre-breakers')).toContainText('Pre-CB-04 not measured');
    if (full) await expect(page.locator('#m7TriageList')).toBeVisible();
    else await expect(page.getByTestId('restricted')).toBeVisible();
    await expect(page.getByTestId('health-not-measured')).toHaveCount(4);
    await gates(page, axe);

    // the server is the authority: a route outside the role is refused whatever the client offers
    const refused = await page.request.get(ops(expected.forbiddenApi));
    expect(refused.status()).toBe(403);
    if (expected.forbiddenPage !== undefined) {
      await page.goto(ops(expected.forbiddenPage));
      await expect(page.getByTestId('forbidden')).toBeVisible();
      await axe(page);
    } else if (expected.rail.includes('08')) {
      await page.getByRole('link', { name: /Attention Observatory/ }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Attention Observatory' })).toBeVisible();
      await expect(page.locator('#waterfallList .wf-row')).toHaveCount(9);
      await gates(page, axe);
    }

    // a stub module of the rail says where it stands (the mockup's context toast), it opens no empty page
    const stub = page.locator('.rail-item--stub').first();
    if ((await stub.count()) > 0) {
      await stub.click();
      await expect(page.locator('.toast-item')).toContainText('ships in a later part');
    }

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with passkey →' })).toBeVisible();
    await expect(page.getByText('You are signed out.')).toBeVisible();
    expect((await page.context().cookies()).filter((c) => c.name === '__Host-ops_session')).toEqual([]);
  });
}

test('SUPER_ADMIN: the experiment audit modal (justification, change held), keyboard drawer, a session revoked server-side', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  const email = await enrolAdmin(page, 'SUPER_ADMIN', 'exp');
  await signIn(page, expectHttpError);
  // a DRAFT experiment through the real route (the mockup draws no create form; its Zone 5 card and audit modal start it)
  const key = `journey_${RUN}`;
  const created = await page.request.post(ops('/api/v1/admin/observatory/experiments'), {
    headers: { origin: ops('').replace(/\/$/, '') },
    data: {
      experiment_key: key,
      slot_key: 'landing.journey_hero',
      variants: ['control', 'b'],
      traffic_pct: 0,
    },
  });
  expect(created.status()).toBe(201);
  await page.getByRole('link', { name: /Attention Observatory/ }).click();
  const card = page.locator('.exp-card', { hasText: key });
  await expect(card).toContainText('DRAFT');
  const start = card.getByRole('button', { name: 'Start…' });
  await start.click();
  const modal = page.getByRole('dialog', { name: `Start ${key}` });
  await expect(modal).toBeVisible();
  // the mockup's mandatory justification is back; the change is held until the server records it (R5a H-4)
  await expect(page.getByLabel('MANDATORY AUDIT JUSTIFICATION (MIN 12 CHARS)')).toBeFocused();
  await expect(modal.getByRole('button', { name: 'Confirm & Apply →' })).toBeDisabled();
  await expect(modal.getByTestId('exp-unavailable')).toContainText('Not available yet');
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(start).toBeFocused();
  await expect(card).toContainText('DRAFT');

  // keyboard: the first waterfall step opens its drawer with Enter, Escape closes it and focus returns to the row
  const firstRow = page.locator('#waterfallList .wf-row').first();
  await firstRow.focus();
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog', { name: 'Landed >10s (AET ≥15s)' });
  await expect(drawer).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close drawer (Escape)' })).toBeFocused();
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(firstRow).toBeFocused();

  // the session ends on the server's side (ops:admin suspend revokes every live session): the next read is a 401 and the card says why
  // the 30-day window asks three reads at once: each is refused, the first one ends the session view
  for (const read of [/waterfall\?days=60$/, /killers\?days=30$/, /dual-buyer\?days=30$/])
    expectHttpError(401, read);
  suspendAdmin(email);
  await page.getByRole('button', { name: '30d' }).click();
  await expect(page.getByRole('button', { name: 'Sign in with passkey →' })).toBeVisible();
  await expect(page.getByText(/Your session ended/)).toBeVisible();
});

test('SUPER_ADMIN: a feature flag changed by the FLAG_SET step-up (real passkey), then changed back', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'flag');
  await signIn(page, expectHttpError);
  await page.getByRole('link', { name: /AI Telemetry/ }).click();
  const table = page.getByTestId('flag-table');
  await expect(table).toBeVisible();
  const row = table
    .locator('tr[data-flag]')
    .filter({ has: page.getByRole('button', { name: /^Turn (on|off)… / }) })
    .first();
  const key = (await row.getAttribute('data-flag')) ?? '';
  for (const round of [1, 2]) {
    const was = (await row.locator('.semantic-pill').innerText()).trim();
    const button = row.getByRole('button', { name: /^Turn (on|off)… / });
    await button.click();
    const modal = page.getByRole('dialog', {
      name: new RegExp(`^Turn ${key.replace('.', '\\.')} (on|off)$`),
    });
    await expect(modal).toBeVisible();
    await page.getByLabel('MANDATORY AUDIT REASON (MIN 3 CHARS)').fill(`journey flag round ${String(round)}`);
    await modal.getByRole('button', { name: 'Review payload →' }).click();
    // WYSIWYS: the exact payload, every key, and its hash, before the passkey signs it
    const payload = modal.getByTestId('signed-payload');
    await expect(payload).toContainText('flag_key');
    await expect(payload).toContainText(key);
    await expect(payload).toContainText(`journey flag round ${String(round)}`);
    await expect(modal.getByText(/SHA-256: [0-9a-f]{16}…/)).toBeVisible();
    if (round === 1) await axe(page);
    await modal.getByRole('button', { name: /^Sign with passkey & turn (on|off) →$/ }).click();
    await expect(modal).toBeHidden();
    await expect(page.locator('.toast-item').last()).toContainText('admin_audit_log');
    await expect(row.locator('.semantic-pill')).toHaveText(was === 'ON' ? 'OFF' : 'ON');
  }
});

test('SUPER_ADMIN: Module 6 refund queue, and a manual refund request signed with the passkey (server answer shown)', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'm6');
  await signIn(page, expectHttpError);
  await page.getByRole('link', { name: /Billing & Audit/ }).click();
  await expect(page).toHaveURL(ops('/m6/refunds'));
  await expect(page.getByRole('heading', { level: 1, name: 'Commercial Controls' })).toBeVisible();
  await expect(page.getByTestId('refunds-table').or(page.getByTestId('refunds-empty'))).toBeVisible();
  await gates(page, axe);

  // no order exists on the scratch database (the Stripe fake is not part of this stack): the request is signed and the server's 404 shown
  await page.getByRole('link', { name: 'Order Actions' }).click();
  await gates(page, axe);
  const order = '0190a0a0-0000-7000-8000-00000000c0de';
  await page.getByLabel('ORDER ID').fill(order);
  const open = page.getByRole('button', { name: 'Request refund…' });
  await open.click();
  const modal = page.getByRole('dialog', { name: /^Request a refund on order/ });
  await page.getByLabel('AMOUNT (EUR)').fill('49');
  await page.getByLabel('REASON CODE').selectOption('DUPLICATE_CHARGE');
  await modal.getByRole('button', { name: 'Review payload →' }).click();
  const payload = modal.getByTestId('signed-payload');
  await expect(payload).toContainText(order);
  await expect(payload).toContainText('4900 (€49.00)');
  await axe(page);
  expectHttpError(404, /\/api\/v1\/admin\/orders\/[^/]+\/refund$/);
  await modal.getByRole('button', { name: /^Sign with passkey & request refund/ }).click();
  await expect(modal.getByTestId('problem')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(open).toBeFocused();
});

test('SUPER_ADMIN: Module 6 ledger: a promo minted by step-up, a channel spend entered, settlement and payouts read', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'ledger');
  await signIn(page, expectHttpError);
  await page.goto(ops('/m6/promos'));
  const code = `JRN-${RUN.toUpperCase()}`;
  const mint = page.getByRole('button', { name: 'Mint code…' });
  await mint.click();
  const modal = page.getByRole('dialog', { name: 'Mint a promo code' });
  await page.getByLabel('CODE (A–Z, 0–9, -)').fill(code);
  await page.getByLabel(/BENEFICIARY REF/).fill('journey.partner');
  await page.getByLabel('PARTNER BOUNTY (CENTS, OPTIONAL)').fill('1500');
  await page.getByLabel(/MANDATORY AUDIT REASON/).fill('journey partner code');
  await modal.getByRole('button', { name: 'Review payload →' }).click();
  await expect(modal.getByTestId('signed-payload')).toContainText('1500 (€15.00)');
  await modal.getByRole('button', { name: /^Sign with passkey & mint/ }).click();
  await expect(modal).toBeHidden();
  const row = page.getByTestId('promos-table').locator('tr', { hasText: code });
  await expect(row).toContainText('IELTS_PARTNER');
  await expect(row).toContainText('€15.00');
  await gates(page, axe);

  await page.getByRole('link', { name: 'Channel Spend' }).click();
  await page.getByRole('button', { name: 'Enter spend…' }).click();
  const spend = page.getByRole('dialog', { name: "Enter a day's channel spend" });
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  await page.getByLabel('DAY (UTC)').fill(yesterday);
  await page.getByLabel('SPEND (USD)').fill('42.50');
  await page.getByLabel(/CHANNEL/).fill('meta');
  await page.getByLabel('UTM SOURCE').fill(`jrn${RUN}`);
  await spend.getByRole('button', { name: 'Save spend →' }).click();
  await expect(spend).toBeHidden();
  await expect(page.getByTestId('spend-table').locator('tr', { hasText: `jrn${RUN}` })).toContainText(
    '$42.50',
  );
  await gates(page, axe);

  for (const [tab, ready] of [
    ['Settlement', /settlement-(table|empty)/],
    ['Payouts', /payouts-(table|empty)/],
  ] as const) {
    await page.getByRole('link', { name: tab }).click();
    await expect(page.getByTestId(ready)).toBeVisible();
    await gates(page, axe);
  }
  await expect(page.getByRole('button', { name: 'Campaigns' })).toBeDisabled();
});

test('SUPER_ADMIN: a permission changed and restored by step-up, its SYSTEM ticket claimed and resolved in M1, both in the audit log', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'roles');
  await signIn(page, expectHttpError);
  await page.goto(ops('/m6/roles'));
  const row = page.getByTestId('roles-table').locator('tr[data-capability="CHANNEL_SPEND_WORK"]');
  await expect(row).toBeVisible();
  await gates(page, axe);
  for (const [round, reason] of [
    [1, 'journey: finance off'],
    [2, 'journey: finance back'],
  ] as const) {
    await row.getByRole('button', { name: /^Edit…/ }).click();
    const modal = page.getByRole('dialog', { name: 'Change who holds CHANNEL_SPEND_WORK' });
    await modal.getByRole('checkbox', { name: /FINANCE_ANALYST/ }).click();
    await page.getByLabel(/MANDATORY AUDIT REASON/).fill(reason);
    await modal.getByRole('button', { name: 'Review payload →' }).click();
    await expect(modal.getByTestId('signed-payload')).toContainText('expected_version');
    if (round === 1) await axe(page);
    await modal.getByRole('button', { name: /^Sign with passkey & change/ }).click();
    await expect(modal).toBeHidden();
    await expect(page.locator('.toast-item').last()).toContainText('PERMISSION CHANGED');
  }
  await expect(row).not.toContainText('CHANGED');

  // the change raised a SYSTEM ticket: claim it, then resolve it with a note code
  await page.getByRole('link', { name: /Command Center/ }).click();
  const ticket = page
    .getByTestId('inbox-table')
    .locator('tr', { hasText: 'ROLE_PERMISSION_CHANGED' })
    .filter({ hasText: 'OPEN' })
    .first();
  await ticket.getByRole('button', { name: /^Open ticket/ }).click();
  const drawer = page.getByRole('dialog', { name: 'ROLE_PERMISSION_CHANGED' });
  await drawer.getByRole('button', { name: 'Claim' }).click();
  await page
    .getByRole('dialog', { name: /^Claim ticket/ })
    .getByRole('button', { name: 'Claim ticket →' })
    .click();
  await expect(drawer).toContainText('IN_PROGRESS');
  await drawer.getByRole('button', { name: 'Resolve…' }).click();
  const resolve = page.getByRole('dialog', { name: /^Resolve ticket/ });
  await page.getByLabel(/NOTE CODE/).fill('PERMISSION_REVIEWED');
  await axe(page);
  await resolve.getByRole('button', { name: 'Resolve ticket →' }).click();
  await expect(page.locator('.toast-item').last()).toContainText('RESOLVED');

  await page.goto(ops('/m6/audit'));
  const audit = page.getByTestId('audit-table');
  await expect(audit.locator('tr', { hasText: 'ROLE_PERMISSION_SET' }).first()).toBeVisible();
  await expect(audit.locator('tr', { hasText: 'DISCREPANCY_RESOLVE' }).first()).toBeVisible();
  await audit
    .locator('tr', { hasText: 'DISCREPANCY_RESOLVE' })
    .first()
    .getByRole('button', { name: /^Before\/after/ })
    .click();
  await expect(page.getByRole('dialog', { name: 'DISCREPANCY_RESOLVE' })).toContainText('RESOLVED');
  await gates(page, axe);
});

test('SUPER_ADMIN: pricing proposal validated as typed, approved by step-up, scheduled, then cancelled by step-up', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'price');
  await signIn(page, expectHttpError);
  await page.goto(ops('/m6/pricing'));
  await expect(page.getByTestId('price-current')).toBeVisible();
  await gates(page, axe);
  // a SUPER_ADMIN's own proposal is approvable only when it starts >= 24 h after the approval: 26 h ahead, whole minute, UTC
  const start = new Date(Date.now() + 26 * 3_600_000).toISOString().slice(0, 16);
  await page.getByLabel('T1 (EUR, WHOLE)').fill('50');
  await page.getByLabel('T2 (EUR, WHOLE)').fill('73');
  await page.getByLabel('T3 (EUR, WHOLE)').fill('96');
  await page.getByLabel('STARTS AT (UTC)').fill(start);
  await page.getByLabel('REASON CODE').selectOption('MARKET_ADJUSTMENT');
  await expect(page.getByTestId('price-ok')).toBeVisible();
  await expect(page.getByTestId('price-validation')).toContainText('₼');
  await gates(page, axe);
  await page.getByRole('button', { name: 'Propose…' }).click();
  const propose = page.getByRole('dialog', { name: 'Propose this price list' });
  await propose.getByRole('button', { name: 'Propose →' }).click();
  await expect(propose).toBeHidden();

  const queue = page.getByTestId('price-queue');
  const row = queue
    .locator('tr', { hasText: '€50.00 / €73.00 / €96.00' })
    .filter({ hasText: 'PROPOSED' })
    .first();
  await row.getByRole('button', { name: 'Approve…' }).click();
  const approve = page.getByRole('dialog', { name: /^Approve price list/ });
  const payload = approve.getByTestId('signed-payload');
  await expect(payload).toContainText('5000 (€50.00)');
  await expect(payload).toContainText(`${start}:00.000Z`);
  await axe(page);
  await approve.getByRole('button', { name: /^Sign with passkey & approve/ }).click();
  await expect(approve).toBeHidden();
  const scheduled = queue
    .locator('tr', { hasText: '€50.00 / €73.00 / €96.00' })
    .filter({ hasText: 'SCHEDULED' })
    .first();
  await expect(scheduled).toBeVisible();

  await scheduled.getByRole('button', { name: 'Cancel…' }).click();
  const cancel = page.getByRole('dialog', { name: /^Cancel scheduled price list/ });
  await cancel.getByRole('button', { name: /^Sign with passkey & cancel the list/ }).click();
  await expect(cancel).toBeHidden();
  await expect(
    page.getByTestId('price-history').locator('tr', { hasText: '€50.00 / €73.00 / €96.00' }).first(),
  ).toContainText('CANCELLED');
  await gates(page, axe);
});

test('mockup comparison @1440: header, rail and ribbon bands vs vault mockup/intelligence.html', async ({
  page,
  browser,
  expectHttpError,
}) => {
  test.skip(VAULT === undefined, 'needs PROMETHEUS_VAULT_DIR');
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'cmp');
  await signIn(page, expectHttpError);
  await page.getByRole('link', { name: /Attention Observatory/ }).click();
  await expect(page.locator('#waterfallList .wf-row')).toHaveCount(9);
  await page.setViewportSize({ width: 1440, height: 900 });
  await settle(page);

  const server = await serveMockup(7191, join(ROOT, 'apps/web-public/dist/client/_astro'), [
    ['/mockup/', join(VAULT ?? '', 'mockup')],
  ]);
  try {
    const mock = await mockupPage(browser, 1440, 'http://127.0.0.1:7191/__fonts.css');
    await mock.goto('http://127.0.0.1:7191/mockup/intelligence.html');
    await settle(mock);
    const bands = [
      '.studio-header',
      '.cockpit-rail',
      '.filter-ribbon',
      '.module-head',
      '.pulse-slab',
    ] as const;
    const report: Record<string, { build: number | null; mockup: number | null }> = {};
    for (const sel of bands) {
      const [a, b] = [await unionBox(page, [sel]), await unionBox(mock, [sel])];
      report[sel] = { build: a?.height ?? null, mockup: b?.height ?? null };
    }
    const rail = await Promise.all(
      [page, mock].map((p) => p.locator('.cockpit-rail').evaluate((el) => el.getBoundingClientRect().width)),
    );
    test
      .info()
      .annotations.push({ type: 'bands', description: JSON.stringify({ ...report, railWidth: rail }) });
    expect(report['.studio-header']?.build).toBe(report['.studio-header']?.mockup);
    expect(report['.filter-ribbon']?.build).toBe(report['.filter-ribbon']?.mockup);
    expect(rail[0]).toBe(rail[1]);

    // the header band, pixel for pixel (the mode switcher and language group are the documented differences)
    const clip = { x: 0, y: 0, width: 1440, height: report['.studio-header']?.build ?? 57 };
    const [a, b] = [await page.screenshot({ clip }), await mock.screenshot({ clip })];
    const diff = await pixelDiff(browser, a, b);
    test.info().annotations.push({ type: 'header pixel diff %', description: String(diff.percent) });
    const shot = async (p: Page, name: string) => p.screenshot({ path: join(OUT, name), fullPage: false });
    await shot(page, 'ops-m8-build-1440.png');
    await shot(mock, 'ops-m8-mockup-1440.png');
    keep('ops', 'ops-m8-build-1440.png', 'ops-m8-mockup-1440.png');
    await mock.context().close();
  } finally {
    server.close();
  }
});
