import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SelfhostError } from '../errors.js';
import { REPO_ROOT } from '../layout.js';
import {
  decryptStream,
  encryptStream,
  MIN_PASSPHRASE_CHARS,
  type BackupKey,
} from '@prometheus/erasures-export';

/**
 * A backup is one folder, `<UTC>/`: `HEADER.json` (plaintext: format, KDF parameters, salt, creation time), `manifest.json.enc`, `pg.dump.enc`, `roles.sql.enc`, `secrets.tar.enc`,
 * `buckets/<name>.tar.enc` and `SHA256SUMS` over every other file as it lies on disk (the ciphertext).
 */
export const HEADER_FILE = 'HEADER.json';
export const SUMS_FILE = 'SHA256SUMS';
export const MANIFEST_FILE = 'manifest.json.enc';
export const BACKUP_FORMAT = 1;
/** Backups are kept 30 days at most (engineering default, for legal to confirm): the erasure ledger is purged 5 days later, so an older backup could bring an erased person back. */
export const BACKUP_RETENTION_DAYS = 30;

export interface FileFact {
  /** Of the PLAINTEXT. */
  readonly sha256: string;
  readonly bytes: number;
}

export interface Manifest {
  readonly format: 1;
  readonly createdAt: string;
  readonly project: string;
  readonly mode: string;
  readonly domain: string;
  readonly generation: string;
  /** The newest migration of the database. */
  readonly migration: string;
  readonly images: Readonly<Record<string, string>>;
  /** `schema.table` to its row count. */
  readonly counts: Readonly<Record<string, number>>;
  /** The settings file as it was (it holds no secret). */
  readonly settings: string;
  readonly files: Readonly<Record<string, FileFact>>;
}

export function assertPassphrase(passphrase: string): void {
  if (passphrase.length < MIN_PASSPHRASE_CHARS)
    throw new SelfhostError(
      'PASSPHRASE_REFUSED',
      `The passphrase must be at least ${String(MIN_PASSPHRASE_CHARS)} characters.`,
      'Write a long passphrase into a file outside the program folder and pass it with --passphrase-file. Keep it: without it the backup cannot be read.',
    );
}

const within = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};

/** The nearest existing ancestor, resolved: a link that points into the program folder does not get round the rule. */
function realTarget(path: string): string {
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(existing.slice(dirname(existing).length).replace(/^[\\/]/, ''));
    existing = dirname(existing);
  }
  return join(realpathSync.native(existing), ...rest);
}

export function assertOutsideProgram(out: string, root: string = REPO_ROOT): void {
  if (within(realpathSync.native(root).toLowerCase(), realTarget(out).toLowerCase()))
    throw new SelfhostError(
      'BACKUP_PATH_REFUSED',
      'A backup is not written inside the program folder: it could be committed to git or removed with it.',
      'Choose a folder outside it, for example on another disk.',
    );
}

export const timestampName = (at: Date): string =>
  at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

/** Streams `source` through encryption into `<dir>/<name>`; the answer is the plaintext's hash and size. */
export async function writeEncrypted(
  dir: string,
  name: string,
  key: BackupKey,
  source: (sink: Writable) => Promise<void>,
): Promise<FileFact> {
  const path = join(dir, ...name.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  const hash = createHash('sha256');
  let bytes = 0;
  const cipher = encryptStream(key, name);
  const written = pipeline(cipher, createWriteStream(path, { flags: 'wx' }));
  const meter = new Writable({
    write(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      bytes += chunk.length;
      if (cipher.write(chunk)) done();
      else cipher.once('drain', () => done());
    },
    final(done) {
      cipher.end();
      done();
    },
  });
  await Promise.all([source(meter), written]);
  return { sha256: hash.digest('hex'), bytes };
}

export const writeEncryptedText = (
  dir: string,
  name: string,
  key: BackupKey,
  text: string,
): Promise<FileFact> =>
  writeEncrypted(dir, name, key, (sink) => pipeline(Readable.from([Buffer.from(text, 'utf8')]), sink));

/** The plaintext of one file as a stream; a flipped byte, another passphrase or a cut file is an error of the stream. */
export function readEncrypted(dir: string, name: string, key: BackupKey): Readable {
  const source = createReadStream(join(dir, ...name.split('/')));
  const plain = decryptStream(key, name);
  source.on('error', (error) => plain.destroy(error));
  return source.pipe(plain);
}

export async function readEncryptedText(dir: string, name: string, key: BackupKey): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of readEncrypted(dir, name, key)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Decrypts to nowhere: the whole file authenticates, and its plaintext is the one the manifest names. */
export async function verifyEncrypted(dir: string, name: string, key: BackupKey): Promise<FileFact> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of readEncrypted(dir, name, key)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

export function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      return entry.isDirectory() ? listFiles(dir, name) : [name];
    })
    .sort();
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function writeSums(dir: string): Promise<void> {
  const lines: string[] = [];
  for (const name of listFiles(dir))
    if (name !== SUMS_FILE) lines.push(`${await sha256File(join(dir, ...name.split('/')))}  ${name}`);
  writeFileSync(join(dir, SUMS_FILE), `${lines.join('\n')}\n`);
}

const hashMismatch = (details: readonly string[]): SelfhostError =>
  new SelfhostError(
    'BACKUP_HASH_MISMATCH',
    'The backup folder is not the one that was written: a file is missing, added or changed.',
    'Use another backup, or copy this one again from where you keep it. Nothing was changed.',
    details,
  );

/** Every file is listed and every listed file is there with its hash. */
export async function verifySums(dir: string): Promise<string[]> {
  let text: string;
  try {
    text = readFileSync(join(dir, SUMS_FILE), 'utf8');
  } catch {
    throw hashMismatch([`no ${SUMS_FILE} in ${dir}`]);
  }
  const listed = new Map(
    text
      .split('\n')
      .filter(Boolean)
      .map((line): [string, string] => [line.slice(66), line.slice(0, 64)]),
  );
  const present = listFiles(dir).filter((name) => name !== SUMS_FILE);
  const problems = [
    ...present.filter((name) => !listed.has(name)).map((name) => `not listed: ${name}`),
    ...[...listed.keys()].filter((name) => !present.includes(name)).map((name) => `missing: ${name}`),
  ];
  for (const name of present)
    if (listed.has(name) && (await sha256File(join(dir, ...name.split('/')))) !== listed.get(name))
      problems.push(`changed: ${name}`);
  if (problems.length > 0) throw hashMismatch(problems);
  return present;
}
