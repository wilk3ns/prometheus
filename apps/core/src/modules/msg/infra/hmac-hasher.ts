import { createHmac } from 'node:crypto';
import type { RecipientHasher } from '../app/ports.js';

/** HMAC-SHA256 (hex) over the trimmed, lower-cased address: the only recipient identifier the outbox and the webhook ledger hold. */
export class HmacRecipientHasher implements RecipientHasher {
  constructor(private readonly key: Buffer) {
    if (key.length < 32) throw new RangeError('the recipient HMAC key is at least 32 bytes');
  }

  hash(email: string): string {
    return createHmac('sha256', this.key).update(email.trim().toLowerCase()).digest('hex');
  }
}
