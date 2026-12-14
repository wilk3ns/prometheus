// ENG-T7 M-C5: Module 4 Knowledge Wiki Studio through the REAL local stack (the ops-journey stack: edge + built ops-api on a scratch
// database whose catalogue `pnpm e2e:seed` imported). Single-writer governance (docs/03): the back-office files a signed REQUEST and the
// wiki-curator decides; the curator process is not part of this stack, so a request stays QUEUED and the journey reads that back by id.
//   WIKI_EDITOR: nodes -> a node's drawer (fields, history) -> a field edit signed with a real passkey -> 202 QUEUED -> My Requests ->
//     the status read back; the quarantine, schema-proposal and crawler reads; gates at 1440/1024 + axe; keyboard to the drawer and back;
//   per role: Student Support and Finance are refused M4 by the page and by the server.
//   needs: the playwright.journey.config.ts header stack for ops-journey, the catalogue seeded, PROMETHEUS_VAULT_DIR.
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
