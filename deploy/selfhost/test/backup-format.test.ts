import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CHUNK_BYTES,
  decryptStream,
  deriveKey,
  encryptStream,
  newHeader,
  parseHeader,
  serialiseHeader,
  type BackupKey,
} from '../cli/backup/crypto.js';
import {
  erasuresSince,
  readErasuresFile,
  writeErasuresFile,
  type LedgerRow,
} from '../cli/backup/erasures.js';
import {
  assertOutsideProgram,
  assertPassphrase,
  verifySums,
  writeEncryptedText,
  writeSums,
  readEncryptedText,
} from '../cli/backup/format.js';
import { assertUsable, countDifferences } from '../cli/backup/restore.js';
import { secretArchiveVolumes } from '../cli/backup/backup.js';
import type { Manifest } from '../cli/backup/format.js';
import { REPO_ROOT } from '../cli/layout.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-backup-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const PASSPHRASE = 'correct horse battery staple';
const at = new Date('2027-01-10T03:00:00Z');

async function through(input: Buffer, transform: ReturnType<typeof encryptStream>): Promise<Buffer> {
  const out: Buffer[] = [];
  // in pieces that do not match the chunk size
  const pieces = Array.from({ length: Math.ceil(input.length / 70_001) }, (_, i) =>
    input.subarray(i * 70_001, (i + 1) * 70_001),
  );
  await pipeline(
    Readable.from(pieces),
    transform,
    new Writable({ write: (chunk: Buffer, _e, done) => (out.push(chunk), done()) }),
  );
  return Buffer.concat(out);
}

describe('[T8-P7] the encryption of a backup', () => {
  let key: BackupKey;
  const plain = Buffer.alloc(CHUNK_BYTES * 2 + 17, 7);

  it('round-trips across chunk boundaries, including an empty file and an exact chunk', async () => {
    key = await deriveKey(PASSPHRASE, newHeader('backup', at));
    for (const size of [0, 1, CHUNK_BYTES, CHUNK_BYTES + 1, plain.length]) {
      const sealed = await through(plain.subarray(0, size), encryptStream(key, 'f'));
      expect((await through(sealed, decryptStream(key, 'f'))).equals(plain.subarray(0, size))).toBe(true);
    }
  });

  it('refuses a flipped byte, a cut file, an extended file, another name and another passphrase', async () => {
    const header = newHeader('backup', at);
    const good = await deriveKey(PASSPHRASE, header);
    const sealed = await through(plain, encryptStream(good, 'f'));
    const flipped = Buffer.from(sealed);
    flipped.writeUInt8(flipped.readUInt8(50) ^ 1, 50);
    const lastFrame = 4 + 17 + 16;
    const wrong = await deriveKey('a different passphrase!!', header);
    const otherHeader = await deriveKey(PASSPHRASE, { ...header, createdAt: '2027-01-11T03:00:00.000Z' });
    for (const [data, name, with_] of [
      [flipped, 'f', good],
      [sealed.subarray(0, sealed.length - lastFrame), 'f', good],
      [Buffer.concat([sealed, sealed.subarray(sealed.length - lastFrame)]), 'f', good],
      [sealed, 'g', good],
      [sealed, 'f', wrong],
      [sealed, 'f', otherHeader],
    ] as const)
      await expect(through(data, decryptStream(with_, name))).rejects.toThrow('could not be decrypted');
  });

  it('accepts only the key derivation it writes', () => {
    const header = newHeader('backup', at);
    expect(parseHeader(serialiseHeader(header))).toEqual(header);
    for (const changed of [{ N: 2 ** 10 }, { N: 2 ** 24 }, { r: 64 }])
      expect(() => parseHeader(JSON.stringify({ ...header, kdf: { ...header.kdf, ...changed } }))).toThrow(
        'not a header',
      );
  });
});

describe('[T8-P7] the backup folder', () => {
  it('any added, missing or changed file is refused', async () => {
    const dir = join(work, 'folder');
    mkdirSync(dir);
    const key = await deriveKey(PASSPHRASE, newHeader('backup', at));
    await writeEncryptedText(dir, 'buckets/a.enc', key, 'hello');
    await writeSums(dir);
    expect(await verifySums(dir)).toEqual(['buckets/a.enc']);
    expect(await readEncryptedText(dir, 'buckets/a.enc', key)).toBe('hello');
    writeFileSync(join(dir, 'extra'), 'x');
    await expect(verifySums(dir)).rejects.toMatchObject({
      code: 'BACKUP_HASH_MISMATCH',
      details: ['not listed: extra'],
    });
    rmSync(join(dir, 'extra'));
    writeFileSync(join(dir, 'buckets', 'a.enc'), 'x', { flag: 'a' });
    await expect(verifySums(dir)).rejects.toMatchObject({ details: ['changed: buckets/a.enc'] });
    rmSync(join(dir, 'buckets', 'a.enc'));
    await expect(verifySums(dir)).rejects.toMatchObject({ details: ['missing: buckets/a.enc'] });
  });

  it('is never written inside the program folder, and needs a real passphrase', () => {
    expect(() => assertOutsideProgram(join(REPO_ROOT, 'backups', 'x'))).toThrow('inside the program folder');
    expect(() => assertOutsideProgram(REPO_ROOT)).toThrow('inside the program folder');
    expect(() => assertOutsideProgram(join(work, 'x', 'y'))).not.toThrow();
    expect(() => assertPassphrase('short')).toThrow('at least 16');
  });

  it('holds every secret volume, the certificates and the init record; never the database files, the object files or a cache', () => {
    const volumes = secretArchiveVolumes('rehearsal');
    expect(volumes).toEqual(
      expect.arrayContaining([
        'secrets_core',
        'secrets_curator',
        'secrets_pg',
        'pki_public',
        'init_state',
        'caddy_data',
      ]),
    );
    for (const not of ['pg_data', 'minio_data', 'clamav_db']) expect(volumes).not.toContain(not);
  });

  it('[C62] refuses a backup older than 30 days or from a newer program', () => {
    const manifest = { format: 1, createdAt: at.toISOString(), migration: '2026121900035' } as Manifest;
    const day = 86_400_000;
    expect(() => assertUsable(manifest, new Date(at.getTime() + 29 * day), '2026121900036')).not.toThrow();
    expect(() => assertUsable(manifest, new Date(at.getTime() + 31 * day), '2026121900036')).toThrow(
      'older than 30 days',
    );
    expect(() => assertUsable(manifest, at, '2026121900034')).toThrow('newer version');
    expect(countDifferences({ a: 1, b: 2 }, { a: 1, b: 3 })).toEqual(['b: 2 in the backup, 3 restored']);
  });
});

describe('[T8-P7][C20] the daily erasures export', () => {
  const row = (n: number): LedgerRow => ({
    kind: 'ACCOUNT',
    subjectId: `00000000-0000-4000-8000-00000000000${String(n)}`,
    erasedAt: '2027-01-11 10:00:00.123456+00',
  });

  it('keeps the original instant, and only files newer than the backup count', async () => {
    const dir = join(work, 'erasures');
    const old = await writeErasuresFile(dir, PASSPHRASE, [row(1)], new Date('2027-01-09T00:00:00Z'));
    await writeErasuresFile(dir, PASSPHRASE, [row(2)], new Date('2027-01-11T00:00:00Z'));
    await writeErasuresFile(dir, PASSPHRASE, [row(2), row(3)], new Date('2027-01-12T00:00:00Z'));
    expect(readFileSync(old).includes(row(1).subjectId)).toBe(false);
    expect(await erasuresSince(dir, PASSPHRASE, at.toISOString())).toEqual({
      files: 2,
      newest: '2027-01-12T00:00:00.000Z',
      rows: [row(2), row(3)],
    });
    expect(await erasuresSince(join(work, 'nowhere'), PASSPHRASE, at.toISOString())).toEqual({
      files: 0,
      rows: [],
    });
    await expect(readErasuresFile(old, 'a different passphrase!!')).rejects.toMatchObject({
      code: 'BACKUP_DECRYPT_FAILED',
    });
  });
});
