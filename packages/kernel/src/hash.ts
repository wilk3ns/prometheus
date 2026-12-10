import { createHash } from 'node:crypto';

declare const sha256Brand: unique symbol;
/**
 * A lower-case hex SHA-256 digest that `sha256Hex` produced. The brand is the proof: a `*_sha256` field of a record that must never hold a value (the admin
 * audit log) accepts this type and no `string`, so a hex-encoded e-mail cannot be passed off as a digest (reviewer M-C1 C2 R-2).
 */
export type Sha256Hex = string & { readonly [sha256Brand]: true };

/** Lower-case hex SHA-256 of raw bytes, or of the UTF-8 encoding of a string. The only producer of `Sha256Hex`. */
export function sha256Hex(input: Uint8Array | string): Sha256Hex {
  const hash = createHash('sha256');
  hash.update(typeof input === 'string' ? Buffer.from(input, 'utf8') : input);
  return hash.digest('hex') as Sha256Hex;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function isSha256Hex(value: string): boolean {
  return SHA256_HEX.test(value);
}
