// ENG-T7 M-C5: Module 4 Knowledge Wiki Studio through the REAL local stack (the ops-journey stack: edge + built ops-api on a scratch
// database whose catalogue `pnpm e2e:seed` imported). Single-writer governance (docs/03): the back-office files a signed REQUEST and the
// wiki-curator decides; the curator process is not part of this stack, so a request stays QUEUED and the journey reads that back by id.
//   WIKI_EDITOR: nodes -> a node's drawer (fields, history) -> a field edit signed with a real passkey -> 202 QUEUED -> My Requests ->
//     the status read back; the quarantine, schema-proposal and crawler reads; gates at 1440/1024 + axe; keyboard to the drawer and back;
//   SUPER_ADMIN (G5 allowlist / crawler, docs/08 step-up): an allowlist host filed through the real WYSIWYS modal and signed with the
//     passkey (202, a curator request: no curator runs here, so it is read back QUEUED in My Requests, never as a table row), and the
//     `crawler.paused` switch turned and turned back (CRAWLER_PAUSE_SET, applied at once); for each, the payload shown key by key is the
//     one sent to /step-up/options (signed) and the one sent to the action route;
//   per role: Student Support and Finance are refused M4 by the page and by the server.
//   needs: the playwright.journey.config.ts header stack for ops-journey, the catalogue seeded, PROMETHEUS_VAULT_DIR.
import type { Locator, Page } from '@playwright/test';
import { HOST } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { RUN, addAuthenticator, enrolAdmin, gates, ops, signIn } from '../../support/ops-journey.ts';

test.use({ appSession: HOST.ops });
test.describe.configure({ mode: 'serial' });
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}` });
});

test('WIKI_EDITOR: a node, its history, a field edit signed with the passkey and filed as a curator request, read back by id', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'WIKI_EDITOR', 'm4');
  await signIn(page, expectHttpError);
  await page.getByRole('link', { name: /Wiki Studio/ }).click();
  await expect(page).toHaveURL(ops('/m4/nodes'));
  await expect(page.getByRole('heading', { level: 1, name: 'Knowledge Wiki Studio' })).toBeVisible();
  const table = page.getByTestId('nodes-table');
  await expect(table).toBeVisible();
  await gates(page, axe);

  // keyboard: the first node's Open, Enter, the drawer, Escape, focus back
  const open = table.getByRole('button', { name: /^Open / }).first();
  await open.focus();
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog').filter({ has: page.getByTestId('node-history') });
  await expect(drawer.getByTestId('node-fields')).toBeVisible();
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(open).toBeFocused();

  await open.click();
  await expect(drawer.getByTestId('node-history')).toBeVisible();
  await drawer.getByRole('button', { name: 'Edit a field…' }).click();
  const modal = page.getByRole('dialog', { name: /^Edit a field of / });
  await page.getByLabel(/FIELD PATH/).fill('journey_note');
  await page.getByLabel('NEW VALUE (JSON)').fill(JSON.stringify(`journey ${RUN}`));
  await page.getByLabel(/OFFICIAL SOURCE URL/).fill('https://www.polimi.it/en/admissions');
  await page.getByLabel(/VERBATIM QUOTE/).fill('Journey quote from the official page.');
  await modal.getByLabel(/MANDATORY REASON/).fill('journey edit round trip');
  await modal.getByRole('button', { name: 'Review payload →' }).click();
  await expect(modal.getByTestId('signed-payload')).toContainText('HUMAN_EDIT');
  await expect(modal.getByTestId('signed-payload')).toContainText('journey_note');
  await axe(page);
  await modal.getByRole('button', { name: /^Sign with passkey & request edit/ }).click();
  await expect(modal).toBeHidden();
  await expect(page.locator('.toast-item').last()).toContainText('WIKI REQUEST QUEUED');
  await page.keyboard.press('Escape');

  await page.getByRole('link', { name: 'My Requests' }).click();
  const requests = page.getByTestId('requests-table');
  await expect(requests).toContainText('HUMAN_EDIT');
  await requests
    .getByRole('button', { name: /^Check status/ })
    .first()
    .click();
  // no curator runs on this stack: the request waits in the inbox, which is the server's honest answer
  await expect(requests).toContainText('QUEUED');
  await gates(page, axe);

  for (const [tab, ready] of [
    ['Quarantine Resolver', /quarantines-(table|empty)/],
    ['Schema Proposals', /proposals-(table|empty)/],
    ['Crawler, Seeds & Allowlist', /runs-(table|empty)/],
  ] as const) {
    await page.getByRole('link', { name: tab }).click();
    await expect(page.getByTestId(ready)).toBeVisible();
    await gates(page, axe);
  }
  // a Wiki Editor never changes the allowlist nor triggers a crawl (L9; docs/08 matrix)
  await expect(page.getByRole('button', { name: 'Add host…' })).toHaveCount(0);
  // R7 M-7: the server refuses a Wiki Editor's allowlist upsert itself (lock L9), whatever the client offers
  const upsert = await page.request.post(ops('/api/v1/admin/wiki/allowlist'), {
    headers: { origin: ops('').replace(/\/$/, '') },
    data: { payload: { kind: 'ALLOWLIST_UPSERT' }, assertion: {} },
  });
  expect(upsert.status()).toBe(403);
  await expect(page.getByRole('button', { name: /^Crawl now…/ })).toHaveCount(0);
});

/** The review's `signed-payload` list as shown: each key with its rendered value (a JSON block's text for a non-string). */
async function shownPayload(modal: Locator): Promise<Record<string, { text: string; json: string | null }>> {
  return modal.getByTestId('signed-payload').evaluate((dl) => {
    const out: Record<string, { text: string; json: string | null }> = {};
    for (const dt of dl.querySelectorAll('dt')) {
      const dd = dt.nextElementSibling;
      out[(dt.textContent ?? '').trim()] = {
        text: (dd?.textContent ?? '').trim(),
        json: dd?.querySelector('pre')?.textContent ?? null,
      };
    }
    return out;
  });
}

/** WYSIWYS: every key shown is a key sent and the reverse, each value as sent (a string verbatim; a boolean as its word; JSON parsed). */
function expectShownIsSent(
  shown: Record<string, { text: string; json: string | null }>,
  sent: Record<string, unknown>,
): void {
  expect(Object.keys(shown).sort()).toEqual(Object.keys(sent).sort());
  for (const [key, value] of Object.entries(sent)) {
    const view = shown[key];
    if (typeof value === 'string') expect(view?.text, key).toBe(value);
    else if (view?.json !== null && view?.json !== undefined)
      expect(JSON.parse(view.json), key).toEqual(value);
    else expect(view?.text.startsWith(String(value)), key).toBe(true);
  }
}

/** The payloads the page sent to POST /api/v1/admin/step-up/options (the ones the passkey signs), in order. */
function watchSigned(page: Page): Record<string, unknown>[] {
  const signed: Record<string, unknown>[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/admin/step-up/options')
      signed.push((r.postDataJSON() as { payload: Record<string, unknown> }).payload);
  });
  return signed;
}

test('SUPER_ADMIN: an allowlist host and the crawler pause, each signed through the WYSIWYS modal with the passkey: shown = signed = sent', async ({
  page,
  axe,
  expectHttpError,
}) => {
  await addAuthenticator(page);
  await enrolAdmin(page, 'SUPER_ADMIN', 'm4al');
  await signIn(page, expectHttpError);
  const signed = watchSigned(page);

  // 1. WIKI_ALLOWLIST_UPSERT: a host added through the real modal
  await page.goto(ops('/m4/crawler'));
  await expect(page.getByRole('heading', { level: 2, name: 'Official Domain Allowlist' })).toBeVisible();
  await page.getByRole('button', { name: 'Add host…' }).click();
  const modal = page.getByRole('dialog', { name: 'Add an official host' });
  const host = `journey-${RUN}.example.org`;
  await modal.locator('#waHost').fill(host);
  await modal.locator('#waCountry').selectOption('PL');
  await modal.locator('#waOrg').selectOption('UNIVERSITY');
  await modal.locator('#waReason').fill('journey allowlist round trip');
  await modal.getByRole('button', { name: 'Review payload →' }).click();
  await expect(modal.getByTestId('payload-sha256')).toHaveText(/SHA-256: [0-9a-f]{64}/);
  const shown = await shownPayload(modal);
  await axe(page);
  const isUpsert = (url: string, method: string) =>
    method === 'POST' && new URL(url).pathname === '/api/v1/admin/wiki/allowlist';
  const sent = page.waitForRequest((r) => isUpsert(r.url(), r.method()));
  const answered = page.waitForResponse((r) => isUpsert(r.url(), r.request().method()));
  await modal.getByRole('button', { name: /^Sign with passkey & request host/ }).click();
  const body = (await sent).postDataJSON() as { payload: Record<string, unknown>; assertion: unknown };
  expect((await answered).status()).toBe(202);
  await expect(modal).toBeHidden();
  await expect(page.locator('.toast-item').last()).toContainText('WIKI REQUEST QUEUED');
  expectShownIsSent(shown, body.payload);
  expect(signed.at(-1)).toEqual(body.payload);
  expect(body.payload).toMatchObject({ kind: 'ALLOWLIST_UPSERT', host, active: true });
  // the curator is the only writer and does not run on this stack: the request is read back QUEUED by its subject, never as a row
  await page.getByRole('link', { name: 'My Requests' }).click();
  const mine = page.getByTestId('requests-table').locator('tr', { hasText: host });
  await expect(mine).toContainText('ALLOWLIST_UPSERT');
  await mine.getByRole('button', { name: /^Check status/ }).click();
  await expect(mine).toContainText('QUEUED');
  await page.goto(ops('/m4/crawler'));
  await expect(page.getByTestId(/allowlist-(table|empty)/)).toBeVisible();
  await expect(page.getByTestId('allowlist-table').locator('tr', { hasText: host })).toHaveCount(0);

  // 2. CRAWLER_PAUSE_SET: the crawler's pause switch turned and turned back (applied by the ops-api at once), each shown = signed = sent
  await page.getByRole('link', { name: /AI Telemetry/ }).click();
  const row = page.getByTestId('flag-table').locator('tr[data-flag="crawler.paused"]');
  await expect(row).toBeVisible();
  const before = (await row.locator('.semantic-pill').innerText()).trim();
  for (const round of [1, 2]) {
    const was = (await row.locator('.semantic-pill').innerText()).trim();
    await row.getByRole('button', { name: /^Turn (on|off)… / }).click();
    const pause = page.getByRole('dialog', { name: /^Turn crawler\.paused (on|off)$/ });
    await pause
      .getByLabel('MANDATORY AUDIT REASON (MIN 3 CHARS)')
      .fill(`journey crawler pause round ${String(round)}`);
    await pause.getByRole('button', { name: 'Review payload →' }).click();
    await expect(pause.getByTestId('payload-sha256')).toHaveText(/SHA-256: [0-9a-f]{64}/);
    const view = await shownPayload(pause);
    const isFlag = (url: string, method: string) =>
      method === 'PATCH' && new URL(url).pathname === '/api/v1/admin/flags/crawler.paused';
    const patch = page.waitForRequest((r) => isFlag(r.url(), r.method()));
    const done = page.waitForResponse((r) => isFlag(r.url(), r.request().method()));
    await pause.getByRole('button', { name: /^Sign with passkey & turn (on|off) →$/ }).click();
    const flagBody = (await patch).postDataJSON() as { payload: Record<string, unknown> };
    expect((await done).status()).toBe(200);
    await expect(pause).toBeHidden();
    expectShownIsSent(view, flagBody.payload);
    expect(signed.at(-1)).toEqual(flagBody.payload);
    expect(flagBody.payload).toMatchObject({ flag_key: 'crawler.paused', enabled: was !== 'ON' });
    await expect(row.locator('.semantic-pill')).toHaveText(was === 'ON' ? 'OFF' : 'ON');
  }
  // restored: the crawler is left as it was found
  await expect(row.locator('.semantic-pill')).toHaveText(before);
});

test('per role: Student Support and Finance are refused M4 by the page and by the server', async ({
  page,
  axe,
  expectHttpError,
}) => {
  for (const role of ['STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const) {
    // each role its own authenticator: a discoverable sign-in must not pick the previous role's passkey
    const remove = await addAuthenticator(page);
    await enrolAdmin(page, role, 'm4');
    await signIn(page, expectHttpError);
    await page.goto(ops('/m4/nodes'));
    await expect(page.getByTestId('forbidden')).toBeVisible();
    await axe(page);
    expect((await page.request.get(ops('/api/v1/admin/wiki/nodes'))).status()).toBe(403);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with passkey →' })).toBeVisible();
    await remove();
  }
});
