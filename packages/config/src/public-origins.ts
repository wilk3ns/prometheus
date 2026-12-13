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

function isLoopbackUrl(value: string): boolean {
  try {
    return isLoopbackOrigin(new URL(value).origin);
  } catch {
    return false;
  }
}

export interface PublicOrigins {
  readonly appPublicOrigin: string;
  readonly publicSiteOrigin: string;
}

/**
 * ONE canonical form for every origin the process compares byte-for-byte (the session cookies' `Origin` check, the ops mutation check, the WebAuthn origin, the links it writes): `new URL(value).origin`,
 * so an upper-case host or a default port (`https://APP.Example.eu:443`) is the same origin the browser sends. A path, a query, a fragment or credentials are refused (an origin has none, and the
 * value would never equal an `Origin` header), and outside the local profile only `https:` is accepted (a `__Host-` cookie never round-trips over http).
 */
export function normaliseOrigin(
  name: string,
  value: string,
  profile: string,
): { readonly ok: true; readonly origin: string } | { readonly ok: false; readonly issue: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, issue: `${name}: not a URL` };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    return { ok: false, issue: `${name}: only http(s) origins are accepted` };
  if (url.username !== '' || url.password !== '')
    return { ok: false, issue: `${name}: an origin carries no credentials` };
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '')
    return { ok: false, issue: `${name}: an origin has no path, query or fragment (${url.origin})` };
  if (profile !== 'local' && url.protocol !== 'https:')
    return { ok: false, issue: `${name}: https is required when INFRA_PROFILE=${profile}` };
  return { ok: true, origin: url.origin };
}

/** The ops console origin (the one the WebAuthn assertions and every ops mutation must come from): the override or `https://ops.<domain>`, canonicalised by `normaliseOrigin`. */
export function resolveOpsOrigin(
  profile: string,
  override: string | undefined,
  publicBaseDomain: string,
): { readonly ok: true; readonly origin: string } | { readonly ok: false; readonly issue: string } {
  const raw = override ?? `https://ops.${publicBaseDomain}`;
  const origin = normaliseOrigin('OPS_ORIGIN', raw, profile);
  // judged on the raw value too, as for the public origins: the operator is told the host first
  if (profile !== 'local' && isLoopbackUrl(raw))
    return { ok: false, issue: `OPS_ORIGIN: a loopback origin is refused when INFRA_PROFILE=${profile}` };
  return origin;
}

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
  const appRaw = env.appPublicOrigin ?? LOCAL_APP_PUBLIC_ORIGIN;
  const siteRaw = env.publicSiteOrigin ?? `https://${publicBaseDomain}`;
  const app = normaliseOrigin('APP_PUBLIC_ORIGIN', appRaw, profile);
  const site = normaliseOrigin('PUBLIC_SITE_ORIGIN', siteRaw, profile);
  if (!app.ok) issues.push(app.issue);
  if (!site.ok) issues.push(site.issue);
  if (!local) {
    // judged on the raw value too: a loopback host over http is BOTH refusals, and the operator is told about the host first
    if (isLoopbackUrl(appRaw))
      issues.push(`APP_PUBLIC_ORIGIN: a loopback origin is refused when INFRA_PROFILE=${profile}`);
    if (isLoopbackUrl(siteRaw))
      issues.push(`PUBLIC_SITE_ORIGIN: a loopback origin is refused when INFRA_PROFILE=${profile}`);
  }
  return issues.length > 0 || !app.ok || !site.ok
    ? { ok: false, issues }
    : { ok: true, origins: { appPublicOrigin: app.origin, publicSiteOrigin: site.origin } };
}
