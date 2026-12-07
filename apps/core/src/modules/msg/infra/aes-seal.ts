import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { SealingPort } from '../app/ports.js';

/**
 * AES-256-GCM sealing of a GUARDIAN / PAYER address (TC-19 F-34). Envelope `0x01 | key_id(1B) | nonce(12) | ciphertext | tag(16)`, the
 * outbox id (16 bytes) is the AAD, so a ciphertext moved to another row does not open. Keys rotate by `key_id`: new rows use `current`,
 * every listed key opens. The nonce is random per seal (96-bit).
 */
export class AesGcmSealing implements SealingPort {
  constructor(
    private readonly keys: ReadonlyMap<number, Buffer>,
    private readonly current: number,
  ) {
    for (const [id, key] of keys) {
      if (!Number.isInteger(id) || id < 0 || id > 255) throw new RangeError('key_id is one byte');
      if (key.length !== 32) throw new RangeError('a sealing key is 32 bytes');
    }
    if (!keys.has(current)) throw new RangeError('the current key id is not in the key set');
  }

  seal(plaintext: string, outboxId: string): Buffer {
    const key = this.keys.get(this.current) as Buffer;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(outboxId));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([1, this.current]), nonce, ct, cipher.getAuthTag()]);
  }

  open(envelope: Buffer, outboxId: string): string {
    if (envelope.length < 2 + 12 + 16 || envelope[0] !== 1) throw new RangeError('unknown seal envelope');
    const key = this.keys.get(envelope[1] as number);
    if (key === undefined) throw new RangeError('unknown seal key id');
    const nonce = envelope.subarray(2, 14);
    const tag = envelope.subarray(envelope.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad(outboxId));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(envelope.subarray(14, envelope.length - 16)),
      decipher.final(),
    ]).toString('utf8');
  }
}

const aad = (outboxId: string): Buffer => Buffer.from(outboxId.replaceAll('-', ''), 'hex');
