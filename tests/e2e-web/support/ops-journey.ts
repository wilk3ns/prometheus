// The ops journeys' shared steps (T7 M-C1, M-C4): a CDP virtual authenticator, an admin seeded by the provisioning CLI whose passkey is made by
// the app's own /enrol page, a real WebAuthn sign-in, and the layout gates every module screen passes.
import type { Page } from '@playwright/test';
import { originUrl } from './edge.ts';
import { expect } from './guard.ts';
import { countPrimaryCtasPerViewport, overflowCulprits, overflowX } from './layout.ts';
import { createAdmin, enrollStart } from './ops-stack.ts';

export type Role = 'SUPER_ADMIN' | 'OPS_MANAGER' | 'WIKI_EDITOR' | 'STUDENT_SUPPORT' | 'FINANCE_ANALYST';

export const ops = (path: string): string => originUrl('ops', path);
export const RUN = Date.now().toString(36);

/**
 * A CDP virtual authenticator (internal, resident keys, user verification): the operator's platform passkey. Returns its remover: a test
 * that signs in as several roles gives each its own authenticator, so a discoverable-credential sign-in cannot pick another role's passkey.
 */
export async function addAuthenticator(page: Page): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return async () => {
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
  };
}

/** Seeds an admin of `role` with the CLI and enrols its passkey through the app's /enrol page; returns its e-mail. */
export async function enrolAdmin(page: Page, role: Role, tag = 'nav'): Promise<string> {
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
export async function signIn(
  page: Page,
  expectHttpError: (status: number, target: RegExp) => void,
): Promise<void> {
  expectHttpError(401, /\/api\/v1\/admin\/me$/);
  await page.goto(ops('/'));
  await page.getByRole('button', { name: 'Sign in with passkey →' }).click();
  await expect(page.getByRole('complementary', { name: 'Backoffice Modules' })).toBeVisible();
}

export async function railNumbers(page: Page): Promise<string[]> {
  return page.getByRole('complementary', { name: 'Backoffice Modules' }).locator('.rail-num').allInnerTexts();
}

export async function gates(page: Page, axe: (page: Page) => Promise<void>): Promise<void> {
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const over = await overflowX(page);
    expect(
      over,
      `no horizontal overflow @${String(width)}${over > 0 ? `: ${(await overflowCulprits(page)).join(', ')}` : ''}`,
    ).toBeLessThanOrEqual(0);
    expect(
      Math.max(...(await countPrimaryCtasPerViewport(page))),
      `<= 1 Ember @${String(width)}`,
    ).toBeLessThanOrEqual(1);
    await axe(page);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
