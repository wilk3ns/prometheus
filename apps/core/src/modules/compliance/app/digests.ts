import { createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '@prometheus/kernel';

/**
 * Keyed per-field digests of the compliance logs (ENG-T4 §2.5). Each business column of a row is stored ALSO as
 * HMAC-SHA256(key, "<column>\x1f<canonical JSON value>") in `field_digests_json`, and the hash chain covers ONLY
 * those digests. GDPR redaction NULLs the personal columns but leaves the digests, so:
 *  - the chain verifies unchanged after redaction (the record hash never depended on the raw values);
 *  - a digest of a redacted e-mail cannot be reversed by guessing (it is keyed; the key lives in SecretsPort);
 *  - every NON-redacted column is still checked against its digest by `chain-verify`.
 * Values are canonicalised (timestamps as ISO-8601 with milliseconds, jsonb via canonical JSON) so a value read
 * back from Postgres digests exactly like the value that was written.
 */
export type DigestValue =
  string | number | boolean | null | Date | Readonly<Record<string, unknown>> | readonly unknown[];

function canonicalValue(value: DigestValue): string {
  return canonicalJson(value instanceof Date ? value.toISOString() : value);
}

export class FieldDigester {
  constructor(private readonly key: string) {
    if (key.length < 32) throw new RangeError('compliance digest key is too short');
  }

  digest(field: string, value: DigestValue): string {
    return createHmac('sha256', this.key)
      .update(`${field}\x1f${canonicalValue(value)}`, 'utf8')
      .digest('hex');
  }

  digestAll(fields: Readonly<Record<string, DigestValue>>): Record<string, string> {
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, this.digest(k, v)]));
  }

  /** Constant-time comparison of a stored digest with the digest of `value`. */
  matches(field: string, value: DigestValue, stored: string): boolean {
    const a = Buffer.from(this.digest(field, value), 'hex');
    const b = Buffer.from(/^[0-9a-f]{64}$/.test(stored) ? stored : '', 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
