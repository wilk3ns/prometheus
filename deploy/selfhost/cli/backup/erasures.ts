import {
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  createWriteStream,
  mkdirSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SelfhostError } from '../errors.js';
import type { OpenStack } from '../stack.js';
import {
  decryptStream,
  deriveKey,
  encryptStream,
  newHeader,
  parseHeader,
  serialiseHeader,
} from './crypto.js';
import { BACKUP_RETENTION_DAYS, timestampName } from './format.js';

/**
 * The erasures of a deployment as their own small encrypted file (A1 H-5): a restored database does not know what was erased after its backup, so the ledger is exported daily and applied again on
 * restore. One file holds the WHOLE ledger of the moment: the first line is the header, the rest is the encrypted list.
 */
export interface LedgerRow {
  readonly kind: 'ACCOUNT' | 'ART9_DOCUMENT';
  readonly subjectId: string;
  /** As Postgres writes it, to the microsecond: replayed unchanged. */
  readonly erasedAt: string;
}

const FILE_NAME = 'erasures.json';
export const ERASURES_PATTERN = /^erasures-\d{8}T\d{6}Z\.enc$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

export function assertLedgerRow(row: LedgerRow): LedgerRow {
  if (
    (row.kind !== 'ACCOUNT' && row.kind !== 'ART9_DOCUMENT') ||
    !UUID.test(row.subjectId) ||
    !INSTANT.test(row.erasedAt)
  )
    throw new Error('not an erasure ledger row');
  return row;
}

/** Purges rows no backup can still need (`compliance.purge_erasure_ledger`, executable by the cluster administrator only), then reads the ledger. */
export async function readLedger(stack: Pick<OpenStack, 'psql'>): Promise<LedgerRow[]> {
  await stack.psql(`SELECT compliance.purge_erasure_ledger(${String(BACKUP_RETENTION_DAYS)});`);
  return selectLedger(stack);
}

export async function selectLedger(stack: Pick<OpenStack, 'psql'>): Promise<LedgerRow[]> {
  const rows = await stack.psql(
    "SET timezone = 'UTC'; SELECT kind, subject_id, erased_at FROM compliance.erasure_ledger ORDER BY erased_at, kind, subject_id;",
  );
  return rows.map((line) => {
    const [kind = '', subjectId = '', erasedAt = ''] = line.split('|');
    return assertLedgerRow({ kind: kind as LedgerRow['kind'], subjectId, erasedAt });
  });
}

export async function writeErasuresFile(
  dir: string,
  passphrase: string,
  rows: readonly LedgerRow[],
  at: Date,
): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const header = newHeader('erasures', at);
  const key = await deriveKey(passphrase, header);
  const path = join(dir, `erasures-${timestampName(at)}.enc`);
  writeFileSync(`${path}.partial`, serialiseHeader(header));
  await pipeline(
    Readable.from([Buffer.from(JSON.stringify(rows), 'utf8')]),
    encryptStream(key, FILE_NAME),
    createWriteStream(`${path}.partial`, { flags: 'a' }),
  );
  renameSync(`${path}.partial`, path);
  return path;
}

export async function readErasuresFile(
  path: string,
  passphrase: string,
): Promise<{ createdAt: string; rows: LedgerRow[] }> {
  try {
    const whole = readFileSync(path);
    const end = whole.indexOf(0x0a);
    const header = parseHeader(whole.subarray(0, end).toString('utf8'));
    if (header.kind !== 'erasures') throw new Error('not an erasures file');
    const key = await deriveKey(passphrase, header);
    const chunks: Buffer[] = [];
    const sink = new PassThrough();
    sink.on('data', (chunk: Buffer) => chunks.push(chunk));
    await pipeline(createReadStream(path, { start: end + 1 }), decryptStream(key, FILE_NAME), sink);
    const rows = JSON.parse(Buffer.concat(chunks).toString('utf8')) as LedgerRow[];
    return { createdAt: header.createdAt, rows: rows.map(assertLedgerRow) };
  } catch {
    throw new SelfhostError(
      'BACKUP_DECRYPT_FAILED',
      `The erasures file ${path} could not be read with this passphrase.`,
      'Use the passphrase it was written with, or move a damaged file away. Nothing was changed.',
    );
  }
}

/** The files of `dir` that are newer than the backup, merged: one row per subject. */
export async function erasuresSince(
  dir: string,
  passphrase: string,
  backupCreatedAt: string,
): Promise<{ files: number; rows: LedgerRow[]; newest: string | undefined }> {
  const names = existsSync(dir) ? readdirSync(dir).filter((name) => ERASURES_PATTERN.test(name)) : [];
  const rows = new Map<string, LedgerRow>();
  let files = 0;
  let newest: string | undefined;
  for (const name of names.sort()) {
    const file = await readErasuresFile(join(dir, name), passphrase);
    if (Date.parse(file.createdAt) <= Date.parse(backupCreatedAt)) continue;
    files += 1;
    if (newest === undefined || Date.parse(file.createdAt) > Date.parse(newest)) newest = file.createdAt;
    for (const row of file.rows) rows.set(`${row.kind}|${row.subjectId}`, row);
  }
  return { files, rows: [...rows.values()], newest };
}
