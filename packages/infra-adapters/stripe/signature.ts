import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stripe webhook signature (`Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "${t}.${rawBody}")>`), shared by
 * the prod adapter and the local fake so both verify exactly the same way. Verification runs on the RAW body,
 * rejects timestamps outside the tolerance (ENG-T4 §4.3: 5 minutes) and compares in constant time; any of several
 * `v1` entries may match (Stripe sends one per active secret during rotation).
 */
export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

export function signStripePayload(secret: string, rawBody: string, unixSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${unixSeconds}.${rawBody}`).digest('hex');
  return `t=${unixSeconds},v1=${mac}`;
}

export function verifyStripeSignature(
  secret: string,
  rawBody: string,
  header: string | undefined,
  nowMs: number,
  toleranceSeconds = STRIPE_SIGNATURE_TOLERANCE_SECONDS,
): boolean {
  if (header === undefined || header.length > 1024) return false;
  let t: string | undefined;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 't') t = value;
    else if (key === 'v1') v1.push(value);
  }
  if (t === undefined || !/^\d{1,12}$/.test(t) || v1.length === 0) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return v1.some((sig) => /^[0-9a-f]{64}$/.test(sig) && timingSafeEqual(expected, Buffer.from(sig, 'hex')));
}
