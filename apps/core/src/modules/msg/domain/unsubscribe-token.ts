import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stateless one-click unsubscribe token (RFC 8058, TC-19): `base64url(JSON{a,c}).base64url(HMAC)` over the applicant id and the channel,
 * keyed by `unsubscribe_token_key`. It has no expiry on purpose (a List-Unsubscribe link must keep working) and reveals only an opaque id.
 */
export interface UnsubscribeClaims {
  readonly applicantId: string;
  readonly channel: 'EMAIL';
}

const mac = (key: Buffer, body: string): Buffer => createHmac('sha256', key).update(`unsub.${body}`).digest();

export function signUnsubscribeToken(key: Buffer, claims: UnsubscribeClaims): string {
  const body = Buffer.from(JSON.stringify({ a: claims.applicantId, c: claims.channel })).toString(
    'base64url',
  );
  return `${body}.${mac(key, body).toString('base64url')}`;
}

export function verifyUnsubscribeToken(key: Buffer, token: string): UnsubscribeClaims | undefined {
  const [body, sig, extra] = token.split('.');
  if (body === undefined || sig === undefined || extra !== undefined) return undefined;
  const expected = mac(key, body);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      a?: unknown;
      c?: unknown;
    };
    if (typeof parsed.a !== 'string' || parsed.c !== 'EMAIL') return undefined;
    return { applicantId: parsed.a, channel: 'EMAIL' };
  } catch {
    return undefined;
  }
}
