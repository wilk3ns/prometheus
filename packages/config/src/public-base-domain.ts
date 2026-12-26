import { z } from 'zod';
import { isDevTestProfile } from './profile.js';

/**
 * Our own public domain (ENG-T5 section 2.1: `pay.`, `app.`, `ops.` and `hooks.` hang off it). The allow-list host policy refuses it and everything under it
 * (COMM-ARCH-T6-OPTION-B section 3.2 item 1), the ops WebAuthn rpId is `ops.<it>`, parent pay links are `https://pay.<it>`.
 */
export const PublicBaseDomain = z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/, {
  message: 'must be a lower-case DNS name',
});

/** The dev-only value; applied for the dev-test profile alone. */
export const LOCAL_PUBLIC_BASE_DOMAIN = 'prometheusedu.eu';

/**
 * ONE rule for every process that reads the domain (core, ops-api, ops CLI, wiki-curator): a default exists for the dev-test profile only. A deployed process with
 * a silently defaulted domain would guard the wrong name, mint pay links for it and fail every ops WebAuthn proof (reviewer MC2B C1 L-5, C3 carry), so outside
 * the dev-test profile a missing value is a boot refusal naming the variable. Returns the domain to use, or the issue text.
 */
export function resolvePublicBaseDomain(
  profile: string,
  value: string | undefined,
): { readonly ok: true; readonly domain: string } | { readonly ok: false; readonly issue: string } {
  if (value !== undefined && value !== '') return { ok: true, domain: value };
  if (isDevTestProfile(profile)) return { ok: true, domain: LOCAL_PUBLIC_BASE_DOMAIN };
  return {
    ok: false,
    issue: `PUBLIC_BASE_DOMAIN: required when INFRA_PROFILE=${profile} (the default exists for the dev-test profile only)`,
  };
}
