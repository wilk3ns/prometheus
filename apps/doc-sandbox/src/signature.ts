import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Jwk } from './config.js';

/**
 * Job authentication (TECH_CONSULT-9 L5): `X-Job-Issued-At: <unix>` and `X-Job-Signature: v1=<base64url ES256 over
 * "v1." + issued_at + "." + hex(sha256(raw body bytes))>`. Verified over the RAW bytes before anything is parsed; a stale
 * (> 30 s either way) or replayed (same `job_id` inside the window) job is refused. The window bounds the replay memory.
 */
export const WINDOW_SECONDS = 30;

export type SignatureVerdict = 'OK' | 'MISSING' | 'STALE' | 'BAD_SIGNATURE';

export class JobVerifier {
  private readonly key: KeyObject;
  private readonly seen = new Map<string, number>();

  constructor(
    jwk: Jwk,
    private readonly nowMs: () => number = Date.now,
  ) {
    this.key = createPublicKey({ key: jwk, format: 'jwk' });
  }

  verify(
    rawBody: Uint8Array,
    issuedAtHeader: string | undefined,
    signatureHeader: string | undefined,
  ): SignatureVerdict {
    if (issuedAtHeader === undefined || signatureHeader === undefined || !signatureHeader.startsWith('v1='))
      return 'MISSING';
    if (!/^\d{1,12}$/.test(issuedAtHeader)) return 'MISSING';
    const issuedAt = Number(issuedAtHeader);
    if (Math.abs(this.nowMs() / 1000 - issuedAt) > WINDOW_SECONDS) return 'STALE';
    const digest = createHash('sha256').update(rawBody).digest('hex');
    let ok: boolean;
    try {
      ok = verify(
        'sha256',
        Buffer.from(`v1.${issuedAt}.${digest}`),
        { key: this.key, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signatureHeader.slice(3), 'base64url'),
      );
    } catch {
      ok = false;
    }
    return ok ? 'OK' : 'BAD_SIGNATURE';
  }

  /** `true` the first time a job id is seen inside the window. Call only AFTER the signature verified. */
  firstSight(jobId: string): boolean {
    const now = this.nowMs();
    for (const [id, at] of this.seen) if (now - at > WINDOW_SECONDS * 2000) this.seen.delete(id);
    if (this.seen.has(jobId)) return false;
    this.seen.set(jobId, now);
    return true;
  }
}
