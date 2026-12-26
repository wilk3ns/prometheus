import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scrypt } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

/**
 * The encryption of a backup (ADR-S-T8-08 as amended by A1 H-5). One key per backup from the passphrase (scrypt, N=2^17, r=8, p=1: 128 MiB of memory, which is above Node's default limit, so `maxmem` is
 * raised), one key per file from it (HKDF over the header's hash and the file's name, so a changed header or a file put in another file's place does not decrypt). Each file is AES-256-GCM in 1 MiB chunks;
 * the nonce is the chunk number, and the additional data is the name, the number and whether it is the last, so cutting, reordering and extending all fail.
 */
export const CHUNK_BYTES = 1024 * 1024;
export const KDF = Object.freeze({ name: 'scrypt', N: 2 ** 17, r: 8, p: 1 } as const);
export const SCRYPT_MAXMEM = 256 * 1024 * 1024;
export const MIN_PASSPHRASE_CHARS = 16;
const TAG_BYTES = 16;
const LAST_FLAG = 0x8000_0000;

export interface Header {
  readonly format: 1;
  readonly kind: 'backup' | 'erasures';
  readonly createdAt: string;
  readonly kdf: {
    readonly name: 'scrypt';
    readonly N: number;
    readonly r: number;
    readonly p: number;
    readonly salt: string;
  };
}

export function newHeader(kind: Header['kind'], createdAt: Date): Header {
  return {
    format: 1,
    kind,
    createdAt: createdAt.toISOString(),
    kdf: { ...KDF, salt: randomBytes(16).toString('base64') },
  };
}

export const serialiseHeader = (header: Header): string => `${JSON.stringify(header)}\n`;

/** Only the parameters this program writes are accepted: a header cannot make the reader spend memory or time of its own choosing. */
export function parseHeader(text: string): Header {
  const raw = JSON.parse(text) as Partial<Header> | null;
  const kdf = raw?.kdf;
  if (
    raw?.format !== 1 ||
    (raw.kind !== 'backup' && raw.kind !== 'erasures') ||
    typeof raw.createdAt !== 'string' ||
    Number.isNaN(Date.parse(raw.createdAt)) ||
    kdf?.name !== KDF.name ||
    kdf.N !== KDF.N ||
    kdf.r !== KDF.r ||
    kdf.p !== KDF.p ||
    typeof kdf.salt !== 'string'
  )
    throw new Error('not a header of this program');
  return { format: 1, kind: raw.kind, createdAt: raw.createdAt, kdf };
}

export class DecryptFailed extends Error {
  override readonly name = 'DecryptFailed';
}

export interface BackupKey {
  /** The key of one file of this backup. */
  forFile(name: string): Buffer;
}

export async function deriveKey(passphrase: string, header: Header): Promise<BackupKey> {
  const salt = Buffer.from(header.kdf.salt, 'base64');
  const master = await new Promise<Buffer>((resolve, reject) => {
    scrypt(
      passphrase.normalize('NFC'),
      salt,
      32,
      { N: header.kdf.N, r: header.kdf.r, p: header.kdf.p, maxmem: SCRYPT_MAXMEM },
      (error, key) => (error === null ? resolve(key) : reject(error)),
    );
  });
  const bound = createHash('sha256').update(serialiseHeader(header)).digest('hex');
  return {
    forFile: (name) =>
      Buffer.from(hkdfSync('sha256', master, salt, `prometheus-backup|${bound}|${name}`, 32)),
  };
}

const nonce = (index: number): Buffer => {
  const out = Buffer.alloc(12);
  out.writeBigUInt64BE(BigInt(index), 4);
  return out;
};
const aad = (name: string, index: number, last: boolean): Buffer =>
  Buffer.from(`${name}|${String(index)}|${last ? 1 : 0}`);

/** Plaintext in, frames out: `[4 bytes: length, high bit = last][ciphertext][16 bytes: tag]`. */
export function encryptStream(key: BackupKey, name: string): Transform {
  const fileKey = key.forFile(name);
  let held: Buffer[] = [];
  let size = 0;
  let index = 0;
  const frame = (plain: Buffer, last: boolean): Buffer => {
    const cipher = createCipheriv('aes-256-gcm', fileKey, nonce(index));
    cipher.setAAD(aad(name, index, last));
    index += 1;
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE((body.length + (last ? LAST_FLAG : 0)) >>> 0);
    return Buffer.concat([length, body, cipher.getAuthTag()]);
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done: TransformCallback) {
      held.push(chunk);
      size += chunk.length;
      // strictly more than one chunk: something is always left for the last frame
      if (size > CHUNK_BYTES) {
        let all = Buffer.concat(held);
        while (all.length > CHUNK_BYTES) {
          this.push(frame(all.subarray(0, CHUNK_BYTES), false));
          all = all.subarray(CHUNK_BYTES);
        }
        held = [all];
        size = all.length;
      }
      done();
    },
    flush(done: TransformCallback) {
      this.push(frame(Buffer.concat(held), true));
      done();
    },
  });
}

export function decryptStream(key: BackupKey, name: string): Transform {
  const fileKey = key.forFile(name);
  let buffered: Buffer = Buffer.alloc(0);
  let index = 0;
  let ended = false;
  const refuse = (): DecryptFailed => new DecryptFailed(`${name} could not be decrypted and authenticated`);
  return new Transform({
    transform(chunk: Buffer, _encoding, done: TransformCallback) {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      try {
        for (;;) {
          if (buffered.length < 4) break;
          const word = buffered.readUInt32BE(0);
          const last = word >= LAST_FLAG;
          const length = last ? word - LAST_FLAG : word;
          if (ended || length > CHUNK_BYTES) throw refuse();
          if (buffered.length < 4 + length + TAG_BYTES) break;
          const decipher = createDecipheriv('aes-256-gcm', fileKey, nonce(index));
          decipher.setAAD(aad(name, index, last));
          decipher.setAuthTag(buffered.subarray(4 + length, 4 + length + TAG_BYTES));
          const plain = Buffer.concat([decipher.update(buffered.subarray(4, 4 + length)), decipher.final()]);
          index += 1;
          ended = last;
          buffered = buffered.subarray(4 + length + TAG_BYTES);
          if (plain.length > 0) this.push(plain);
        }
        done();
      } catch {
        done(refuse());
      }
    },
    flush(done: TransformCallback) {
      done(ended && buffered.length === 0 ? null : refuse());
    },
  });
}
