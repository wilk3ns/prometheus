import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * ElevenLabs post-call webhook signature (`ElevenLabs-Signature: t=<unix seconds>,v0=<hex HMAC-SHA256>`), computed
 * over `${t}.${rawBody}` with the workspace webhook secret. Verification is constant-time and rejects timestamps
 * outside the tolerance window (replay protection on top of the single-flight WF-11 workflow id).
 */
export const POST_CALL_TOLERANCE_SECONDS = 30 * 60;

export function signPostCall(secret: string, rawBody: string, unixSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${unixSeconds}.${rawBody}`).digest('hex');
  return `t=${unixSeconds},v0=${mac}`;
}

export function verifyPostCallSignature(
  secret: string,
  rawBody: string,
  header: string | undefined,
  nowMs: number,
  toleranceSeconds = POST_CALL_TOLERANCE_SECONDS,
): boolean {
  if (header === undefined || header.length > 512) return false;
  const parts = new Map<string, string>();
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i > 0) parts.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  const t = parts.get('t');
  const v0 = parts.get('v0');
  if (t === undefined || v0 === undefined || !/^\d{1,12}$/.test(t) || !/^[0-9a-f]{64}$/.test(v0))
    return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(v0, 'hex'));
}
