import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stateless reminder-mute token (TC-19 F-32), carried in the URL fragment of the e-mail link (`/reminders/mute#m=<token>`) so a link scanner
 * never sends it to a server: `base64url(JSON{a,e}).base64url(HMAC)` over the application id and an expiry (epoch seconds), keyed by
 * `reminder_mute_key`. Muting is idempotent, so the token is reusable until it expires (30 days). It authorises ONE action on ONE
 * application and reveals only an opaque id. The signed bytes are domain-separated (`mute.`) from every other token of the platform.
 */
export const MUTE_TOKEN_TTL_MS = 30 * 86_400_000;

export interface MuteClaims {
  readonly applicationId: string;
  readonly expiresAt: Date;
}

const mac = (key: Buffer, body: string): Buffer => createHmac('sha256', key).update(`mute.${body}`).digest();

export function signMuteToken(key: Buffer, claims: MuteClaims): string {
  const body = Buffer.from(
    JSON.stringify({ a: claims.applicationId, e: Math.floor(claims.expiresAt.getTime() / 1000) }),
  ).toString('base64url');
  return `${body}.${mac(key, body).toString('base64url')}`;
}

/** `undefined` for a forged, malformed or expired token (one answer: the caller cannot tell which). */
export function verifyMuteToken(key: Buffer, token: string, now: Date): MuteClaims | undefined {
  if (token.length > 256) return undefined;
  const [body, sig, extra] = token.split('.');
  if (body === undefined || sig === undefined || extra !== undefined) return undefined;
  const expected = mac(key, body);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      a?: unknown;
      e?: unknown;
    };
    if (typeof parsed.a !== 'string' || typeof parsed.e !== 'number' || !Number.isInteger(parsed.e))
      return undefined;
    if (parsed.e * 1000 <= now.getTime()) return undefined;
    return { applicationId: parsed.a, expiresAt: new Date(parsed.e * 1000) };
  } catch {
    return undefined;
  }
}
