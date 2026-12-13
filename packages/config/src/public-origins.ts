import { z } from 'zod';

/**
 * The two browser origins the core writes into links people open from a mailbox or a chat (ENG-T7 M-0.2b):
 *   - the STUDENT APP (`app.<domain>`: magic links, vault links, application pages) and
 *   - the PUBLIC SITE (the apex: the unsubscribe and reminder-mute pages, the one-click unsubscribe endpoint, the landing).
 * They are different origins with different cookies and different CSPs; a link built from the wrong one lands on a host that does not serve it. A default exists for
 * the local profile only (the dev server and the local edge): a deployed process with a localhost link in its mail would send real people to nowhere, so outside the local
 * profile an unset or loopback origin is a boot refusal naming the variable.
 */
export const LOCAL_APP_PUBLIC_ORIGIN = 'http://localhost:5173';

export const OriginUrl = z.url({ protocol: /^https?$/ });

const LOOPBACK_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|.*\.localhost)$/i;

/** `true` for `localhost`, `*.localhost`, `127.x.x.x` and `[::1]` (what a deployed link must never name). */
export function isLoopbackOrigin(origin: string): boolean {
  return LOOPBACK_HOST.test(new URL(origin).hostname);
}

export interface PublicOrigins {
  readonly appPublicOrigin: string;
  readonly publicSiteOrigin: string;
}

const stripSlash = (origin: string): string => origin.replace(/\/$/, '');

/**
 * ONE rule for the process that mints links (core): the app origin defaults to the dev server and the public site to `https://<PUBLIC_BASE_DOMAIN>` (itself required outside
 * local), both for the local profile; elsewhere the app origin must be set and neither may be a loopback address. Takes the profile as text so T8's wider enum needs no edit here.
 */
export function resolvePublicOrigins(
  profile: string,
  env: { readonly appPublicOrigin: string | undefined; readonly publicSiteOrigin: string | undefined },
  publicBaseDomain: string,
):
  { readonly ok: true; readonly origins: PublicOrigins } | { readonly ok: false; readonly issues: string[] } {
  const issues: string[] = [];
  const local = profile === 'local';
  if (env.appPublicOrigin === undefined && !local)
    issues.push(
      `APP_PUBLIC_ORIGIN: required when INFRA_PROFILE=${profile} (the localhost default exists for the local profile only)`,
    );
  const appPublicOrigin = stripSlash(env.appPublicOrigin ?? LOCAL_APP_PUBLIC_ORIGIN);
  const publicSiteOrigin = stripSlash(env.publicSiteOrigin ?? `https://${publicBaseDomain}`);
  if (!local) {
    if (isLoopbackOrigin(appPublicOrigin))
      issues.push(`APP_PUBLIC_ORIGIN: a loopback origin is refused when INFRA_PROFILE=${profile}`);
    if (isLoopbackOrigin(publicSiteOrigin))
      issues.push(`PUBLIC_SITE_ORIGIN: a loopback origin is refused when INFRA_PROFILE=${profile}`);
  }
  return issues.length > 0
    ? { ok: false, issues }
    : { ok: true, origins: { appPublicOrigin, publicSiteOrigin } };
}
