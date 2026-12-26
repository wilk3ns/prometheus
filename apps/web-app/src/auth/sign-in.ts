import { apiPath } from '@prometheus/api-client';
import type { SessionTokens } from '@prometheus/contracts';
import { vendorAdapters } from '../adapters/ports';
import { VendorStepError, type OidcProviderName } from '../adapters/types';
import type { Locale } from '../locale';
import { session } from '../session/app-session';

/**
 * The student sign-in routes (apps/core identity, BUILDER-M02B session transport). Every call goes through `session.auth` (no bearer,
 * no refresh loop); a browser request carries its `Origin`, so the refresh credential arrives only as the `__Host-prom_rt` cookie and
 * the JSON holds the access token alone, which `session.signedIn` keeps in memory. Vendor material (ID token, Turnstile token) only
 * passes through to the request body.
 */

/**
 * R4b N-K: `POST /auth/logout` (cookie only, no body) revokes the family a discarded sign-in answer created, so the next boot's refresh
 * probe cannot sign the person in after they cancelled. Fail-closed: if the person had meanwhile signed in another way in this tab, the
 * cookie in the jar is the late answer's anyway, so revoking it at worst asks them to sign in again; never a session they did not choose.
 */
function revokeStraySession(): void {
  session.auth.post(apiPath`/api/v1/auth/logout`).catch(() => undefined);
}

const live = (signal: AbortSignal): void => {
  if (signal.aborted) throw new VendorStepError('cancelled');
};

/**
 * Google / Apple: server nonce -> provider ID token (OidcPort) -> bot check (CaptchaPort) -> `POST /auth/oauth/{provider}`. R4a c3 M-11:
 * `signal` aborts the whole step: after it aborts, no vendor step continues, no `POST /auth/oauth/*` is sent and no session is taken.
 */
export async function signInWithProvider(
  provider: OidcProviderName,
  host: HTMLElement,
  locale: Locale,
  signal: AbortSignal,
): Promise<SessionTokens> {
  const { nonce } = await session.auth.post<{ nonce: string }>(apiPath`/api/v1/auth/nonce`, { provider });
  live(signal);
  const vendors = await vendorAdapters();
  const idToken = await vendors.oidc.idToken(provider, nonce, host, locale, signal);
  live(signal);
  const turnstile = await vendors.captcha.token(host, locale, 'signin', signal);
  live(signal);
  const path = provider === 'GOOGLE' ? apiPath`/api/v1/auth/oauth/google` : apiPath`/api/v1/auth/oauth/apple`;
  let tokens: SessionTokens;
  try {
    tokens = await session.auth.post<SessionTokens>(
      path,
      { id_token: idToken, turnstile_token: turnstile },
      { signal },
    );
  } catch (failure) {
    if (!signal.aborted) throw failure;
    // R4b N-K: the request was on the wire when the person cancelled; its answer may already have set the refresh cookie
    revokeStraySession();
    throw new VendorStepError('cancelled');
  }
  if (signal.aborted) {
    // an answer that arrives after the cancel is not taken (the person chose another way in), and the cookie it set is revoked
    revokeStraySession();
    throw new VendorStepError('cancelled');
  }
  session.signedIn(tokens);
  return tokens;
}

/** `POST /auth/email/start`: the server mails a 6-digit code (and a magic link) in `locale`. */
export async function startEmail(email: string, host: HTMLElement, locale: Locale): Promise<void> {
  const vendors = await vendorAdapters();
  const turnstile = await vendors.captcha.token(host, locale, 'signin');
  await session.auth.post(apiPath`/api/v1/auth/email/start`, {
    email,
    turnstile_token: turnstile,
    preferred_language: locale,
  });
}

/** `POST /auth/email/verify` with the typed code. */
export async function verifyEmailCode(email: string, otp: string): Promise<SessionTokens> {
  const tokens = await session.auth.post<SessionTokens>(apiPath`/api/v1/auth/email/verify`, { email, otp });
  session.signedIn(tokens);
  return tokens;
}

/** `POST /auth/email/verify` with the magic-link token the address-bar scrub captured (ADR-S-T7-13; it lives only in this call). */
export async function verifyMagicToken(token: string): Promise<SessionTokens> {
  const tokens = await session.auth.post<SessionTokens>(apiPath`/api/v1/auth/email/verify`, {
    magic_token: token,
  });
  session.signedIn(tokens);
  return tokens;
}

export const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const OTP_SHAPE = /^\d{6}$/;
