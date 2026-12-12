import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Svix webhook verification (what Resend signs with), without the `svix` package (TC-19 F-19). Key = base64 of the secret without `whsec_`;
 * expected = base64(HMAC-SHA256(key, `${id}.${timestamp}.${rawBody}`)), compared against every `v1,<sig>` entry in constant time on equal
 * lengths; the timestamp must be within 300 s of now.
 */
export const SVIX_TOLERANCE_S = 300;
export const WEBHOOK_BODY_LIMIT_BYTES = 64 * 1024;

export interface SvixHeaders {
  readonly id: string | undefined;
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
}

export type SvixVerdict = 'OK' | 'MALFORMED' | 'STALE' | 'BAD_SIGNATURE' | 'TOO_LARGE';

export function verifySvix(secret: string, h: SvixHeaders, rawBody: string, nowEpochS: number): SvixVerdict {
  if (Buffer.byteLength(rawBody, 'utf8') > WEBHOOK_BODY_LIMIT_BYTES) return 'TOO_LARGE';
  if (h.id === undefined || h.timestamp === undefined || h.signature === undefined) return 'MALFORMED';
  if (!/^[0-9]{1,12}$/.test(h.timestamp) || h.id.length === 0 || h.id.length > 128) return 'MALFORMED';
  if (Math.abs(nowEpochS - Number(h.timestamp)) > SVIX_TOLERANCE_S) return 'STALE';
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64');
  const expected = createHmac('sha256', key).update(`${h.id}.${h.timestamp}.${rawBody}`).digest();
  for (const entry of h.signature.split(' ')) {
    const [version, sig] = entry.split(',');
    if (version !== 'v1' || sig === undefined) continue;
    const given = Buffer.from(sig, 'base64');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return 'OK';
  }
  return 'BAD_SIGNATURE';
}

/** The signature a sender (the local fake, a test) attaches. */
export function signSvix(secret: string, id: string, timestampS: number, rawBody: string): string {
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestampS}.${rawBody}`).digest('base64')}`;
}
