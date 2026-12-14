// Vendor profiles of the ADR-S-T7-16 auto-guard (R3a HIGH; ADR-S-T7-21 section (b)). Every spec runs under `none`: no request may leave the
// page's origin, no cookie may exist, no storage may be written. Only the env-gated Stripe spec (specs/stripe/**) sets `stripe`, and the
// `vendor-profile` rule of scripts/fitness/web-surfaces.mjs keeps the option out of every other file. Under `stripe`:
//   - main-frame requests may go off-origin only to the Stripe origins of the pay. prod CSP (deploy/edge/matrix.mjs, read, never copied);
//   - a subframe may request anything only inside a Stripe `frame-src` subtree (Stripe's iframes and what they embed, e.g. hCaptcha);
//   - `STRIPE_BANNED_HOSTS` fail everywhere (the advanced-fraud-signals hosts `advancedFraudSignals: false` must keep away);
//   - cookies are judged by `judgeCookies`: exactly one `__cf_bm` on exactly `.hcaptcha.com`, lifetime at most 3600 s, is tolerated; any
//     cookie on or above a Prometheus host fails, `__stripe_mid` / `__stripe_sid` fail on any domain, everything else fails;
//   - storage writes are tagged with the writing frame's origin and the key they name: a Prometheus-origin write always fails; a write
//     inside the Stripe subtree passes only when it is EXACTLY on `STRIPE_ALLOWED_VENDOR_WRITES` (origin + API + key; R3a MED, ADR-S-T7-21
//     amendment), and is still reported as a test annotation; any other vendor write fails.
import { cspFor } from '../../../deploy/edge/matrix.mjs';

export type VendorProfile = 'none' | 'stripe';

/** A cookie as the guard reads it from the browser context (HttpOnly and third-party included). */
export interface GuardCookie {
  readonly name: string;
  readonly domain: string;
  /** Unix seconds; -1 for a session cookie (Playwright's convention). */
  readonly expires: number;
  readonly path?: string;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: 'Strict' | 'Lax' | 'None';
}

/**
 * ADR-S-T7-07 (BUILDER-M02B): the ONE cookie the student app's origin may hold, and only after a sign-in: the refresh credential
 * `__Host-prom_rt`, HttpOnly, Secure, SameSite=Strict, Path=/, host-only on app. (no Domain attribute). The guard's `appSession` option
 * (signed-in journeys only) accepts exactly this cookie, exactly once, on exactly the app host; anything else is still judged as usual.
 */
export const APP_SESSION_COOKIE = '__Host-prom_rt';
/** ADR-S-T7-08: the ops. session cookie (the only cookie a signed-in ops journey may hold). */
export const OPS_SESSION_COOKIE = '__Host-ops_session';

/** The session cookie a signed-in journey on `host` may hold: ops. has its own (ADR-S-T7-08), every other host the app's (ADR-S-T7-07). */
export const sessionCookieOf = (host: string): string =>
  host.startsWith('ops.') ? OPS_SESSION_COOKIE : APP_SESSION_COOKIE;

export function judgeAppSessionCookies(
  cookies: readonly GuardCookie[],
  appHost: string,
): { readonly rest: readonly GuardCookie[]; readonly problems: readonly string[] } {
  const cookieName = sessionCookieOf(appHost);
  const session = cookies.filter((c) => c.name === cookieName);
  const problems: string[] = [];
  if (session.length > 1) problems.push(`${cookieName} appears ${String(session.length)} times`);
  for (const c of session) {
    const wrong = [
      c.domain !== appHost && `domain ${c.domain} (host-only ${appHost} expected)`,
      c.path !== '/' && `path ${c.path ?? '?'}`,
      c.httpOnly !== true && 'not HttpOnly',
      c.secure !== true && 'not Secure',
      c.sameSite !== 'Strict' && `SameSite=${c.sameSite ?? '?'}`,
    ].filter((x): x is string => typeof x === 'string');
    if (wrong.length > 0) problems.push(`${cookieName}: ${wrong.join(', ')}`);
  }
  return { rest: cookies.filter((c) => c.name !== cookieName), problems };
}

export const STRIPE_EXEMPT_COOKIE = {
  name: '__cf_bm',
  domain: '.hcaptcha.com',
  maxLifetimeSeconds: 3600,
} as const;
export const STRIPE_BANNED_COOKIES: readonly string[] = ['__stripe_mid', '__stripe_sid'];
export const STRIPE_BANNED_HOSTS: readonly string[] = ['m.stripe.network', 'm.stripe.com'];

/** The vendor sources of one directive of the pay. production CSP. */
function payProdSources(directive: string): string[] {
  for (const part of cspFor('pay', 'prod').split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name === directive)
      return sources.filter((s) => s.startsWith('https://')).map((s) => new URL(s).origin);
  }
  return [];
}

/** Origins the pay. page itself may reach (script, API, frames): exactly what the edge CSP allows it, no more. */
export const STRIPE_PAGE_ORIGINS: readonly string[] = [
  ...new Set(['script-src', 'connect-src', 'frame-src'].flatMap(payProdSources)),
];
/** Roots of the Stripe frame subtree: a subframe at or under one of these may load what Stripe's own frames load. */
export const STRIPE_FRAME_ORIGINS: readonly string[] = payProdSources('frame-src');

const originOf = (target: string): string | null => {
  try {
    return new URL(target).origin;
  } catch {
    return null;
  }
};

const banned = (target: string): boolean => {
  try {
    return STRIPE_BANNED_HOSTS.includes(new URL(target).hostname);
  } catch {
    return false;
  }
};

/**
 * Whether an off-origin request is allowed. `frameChain` is the URL of the requesting frame and each ancestor up to (not including) the
 * main frame; empty for a main-frame request.
 */
export function offOriginAllowed(
  profile: VendorProfile,
  target: string,
  frameChain: readonly string[],
): boolean {
  if (profile === 'none' || banned(target)) return false;
  const origin = originOf(target);
  if (origin === null || !origin.startsWith('https://')) return false;
  if (frameChain.length === 0) return STRIPE_PAGE_ORIGINS.includes(origin);
  return frameChain.some((url) => {
    const frameOrigin = originOf(url);
    return frameOrigin !== null && STRIPE_FRAME_ORIGINS.includes(frameOrigin);
  });
}

/** `host` is on or under the cookie's domain (a cookie scoped to `.prometheusedu.eu` lands on `pay.prometheusedu.eu`). */
function coversHost(cookieDomain: string, host: string): boolean {
  const domain = cookieDomain.replace(/^\./, '').toLowerCase();
  const h = host.toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

/**
 * Every cookie the profile does not tolerate, as a problem line. `prometheusHosts` are the hosts the test visited (the pay. host, the
 * apex): a cookie that would reach one of them fails in every profile.
 */
export function judgeCookies(
  profile: VendorProfile,
  cookies: readonly GuardCookie[],
  opts: { readonly prometheusHosts: readonly string[]; readonly nowSeconds: number },
): string[] {
  const problems: string[] = [];
  let exempted = 0;
  for (const cookie of cookies) {
    const label = `cookie ${cookie.name}@${cookie.domain}`;
    if (opts.prometheusHosts.some((host) => coversHost(cookie.domain, host))) {
      problems.push(`${label} on a Prometheus host`);
      continue;
    }
    if (STRIPE_BANNED_COOKIES.includes(cookie.name)) {
      problems.push(`${label} is a banned Stripe fraud-signals cookie`);
      continue;
    }
    const exempt =
      profile === 'stripe' &&
      cookie.name === STRIPE_EXEMPT_COOKIE.name &&
      cookie.domain === STRIPE_EXEMPT_COOKIE.domain;
    if (!exempt) {
      problems.push(`${label} is not exempt under vendor profile '${profile}'`);
      continue;
    }
    const lifetime = cookie.expires === -1 ? 0 : cookie.expires - opts.nowSeconds;
    if (lifetime > STRIPE_EXEMPT_COOKIE.maxLifetimeSeconds) {
      problems.push(
        `${label} lives ${String(Math.round(lifetime))} s (> ${String(STRIPE_EXEMPT_COOKIE.maxLifetimeSeconds)} s)`,
      );
      continue;
    }
    exempted += 1;
    if (exempted > 1) problems.push(`${label} appears more than once`);
  }
  return problems;
}

/** A storage write as the trap tags it: `<api>[ "<key>"] @ <origin of the writing frame>` (support/client-state.ts). */
export function splitWrite(write: string): {
  readonly api: string;
  readonly key: string | null;
  readonly origin: string;
} {
  const at = write.lastIndexOf(' @ ');
  const head = at === -1 ? write : write.slice(0, at);
  const origin = at === -1 ? '' : write.slice(at + 3);
  const space = head.indexOf(' ');
  if (space === -1) return { api: head, key: null, origin };
  try {
    const key: unknown = JSON.parse(head.slice(space + 1));
    return { api: head.slice(0, space), key: typeof key === 'string' ? key : null, origin };
  } catch {
    return { api: head, key: null, origin };
  }
}

/** One storage write a vendor frame may make: exact origin, exact API, exact key, with the reason it is tolerated. */
export interface AllowedVendorWrite {
  readonly origin: string;
  readonly api: string;
  readonly key: string;
  readonly purpose: string;
}

/**
 * The exhaustive list of storage writes tolerated inside Stripe's frames under the `stripe` profile (R3a MED; ADR-S-T7-21 amendment to
 * be written by the architect). Measured with the env-gated spec (specs/stripe/pay-stripe.spec.ts, Stripe test mode). Anything not listed
 * here, a new key, another API or another origin, fails the guard: a Stripe.js change that starts persisting something new is caught.
 */
export const STRIPE_ALLOWED_VENDOR_WRITES: readonly AllowedVendorWrite[] = [
  {
    // measured 2026-12-14 (T7 M-A3R, Stripe test mode, Stripe's public sample key): the only write Stripe.js makes in its own frame.
    // A Web Storage availability probe (written and removed at once; the frame's storage is partitioned under the pay. site); it
    // carries no identifier. To be named in the ADR-S-T7-21 amendment and the privacy notice (R3a MED).
    origin: 'https://js.stripe.com',
    api: 'localStorage.setItem',
    key: '__storage_test__',
    purpose:
      'Stripe.js Web Storage availability probe inside its own iframe (set and removed immediately; no identifier)',
  },
];

const allowedVendorWrite = (api: string, key: string | null, origin: string): boolean =>
  STRIPE_ALLOWED_VENDOR_WRITES.some((w) => w.origin === origin && w.api === api && w.key === key);

/**
 * Writes that fail the guard, and (under `stripe`) the allow-listed writes made inside vendor frames, reported. A write tagged with a
 * Prometheus origin (any origin the test committed a top-level document on), an opaque or a missing origin always fails; under `none`
 * every write fails; under `stripe` a vendor-frame write passes only when it is on `STRIPE_ALLOWED_VENDOR_WRITES` exactly.
 */
export function judgeWrites(
  profile: VendorProfile,
  writes: readonly string[],
  prometheusOrigins: readonly string[],
  allowed: (api: string, key: string | null, origin: string) => boolean = allowedVendorWrite,
): { readonly failing: string[]; readonly vendor: string[] } {
  const failing: string[] = [];
  const vendor: string[] = [];
  for (const write of writes) {
    const { api, key, origin } = splitWrite(write);
    const ours = origin === '' || origin === 'null' || prometheusOrigins.includes(origin);
    if (profile === 'stripe' && !ours && origin.startsWith('https://') && allowed(api, key, origin))
      vendor.push(write);
    else failing.push(write);
  }
  return { failing, vendor };
}
