import { Readable, type Transform } from 'node:stream';
import {
  erasuresExportInstant,
  type ErasuresExport,
  type ErasuresExportStorePort,
} from '@prometheus/infra-ports';
import {
  decryptStream,
  deriveKey,
  encryptStream,
  newHeader,
  parseHeader,
  serialiseHeader,
} from './crypto.js';
import { parsePayload, serialisePayload, type ErasuresPayload } from './payload.js';

/** The name the encrypted part is bound to (its key and its additional data): it is not a file of its own. */
const CONTENT_NAME = 'erasures.json';

/** `20270110T030000Z`: whole seconds, so names sort by time. */
const timestampName = (at: Date): string =>
  at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

export const erasuresFileName = (at: Date): string => `erasures-${timestampName(at)}.enc`;

async function collect(input: Buffer, transform: Transform): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const source = Readable.from([input]);
  source.on('error', (error) => transform.destroy(error));
  for await (const chunk of source.pipe(transform)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** The export as it is stored: a line of plain JSON (the header), then the encrypted payload. */
export async function encodeErasures(
  payload: ErasuresPayload,
  passphrase: string,
  at: Date,
): Promise<{ readonly name: string; readonly bytes: Uint8Array }> {
  const header = newHeader('erasures', at);
  const key = await deriveKey(passphrase, header);
  const body = await collect(
    Buffer.from(serialisePayload(payload), 'utf8'),
    encryptStream(key, CONTENT_NAME),
  );
  return {
    name: erasuresFileName(at),
    bytes: Buffer.concat([Buffer.from(serialiseHeader(header), 'utf8'), body]),
  };
}

export class ErasuresExportUnreadable extends Error {
  override readonly name = 'ErasuresExportUnreadable';
  readonly code = 'ERASURES_EXPORT_UNREADABLE';
  constructor(readonly exportName: string) {
    super(
      `ERASURES_EXPORT_UNREADABLE: ${exportName} was changed, was written with another passphrase or is not an export`,
    );
  }
}

/** The payload of the export `name`. Its name must say what its (authenticated) header says: a renamed old export is not a new one. */
export async function decodeErasures(
  name: string,
  bytes: Uint8Array,
  passphrase: string,
): Promise<ErasuresPayload> {
  try {
    const whole = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = whole.indexOf(0x0a);
    const header = parseHeader(whole.subarray(0, end).toString('utf8'));
    if (header.kind !== 'erasures' || erasuresFileName(new Date(header.createdAt)) !== name)
      throw new Error('not this export');
    const key = await deriveKey(passphrase, header);
    const plain = await collect(whole.subarray(end + 1), decryptStream(key, CONTENT_NAME));
    return parsePayload(plain.toString('utf8'));
  } catch {
    throw new ErasuresExportUnreadable(name);
  }
}

export interface ErasuresSince extends ErasuresPayload {
  readonly files: number;
  /** The newest export read; `undefined` when none is newer than the backup. */
  readonly newest: string | undefined;
}

/** The exports written after `backupCreatedAt`. A name holds whole seconds, so one from the second of the backup is not counted: whether it is newer cannot be told. */
export const exportsSince = (
  exports: readonly ErasuresExport[],
  backupCreatedAt: string,
): readonly ErasuresExport[] =>
  exports.filter((file) => Date.parse(file.createdAt) > Date.parse(backupCreatedAt));

/**
 * Every export newer than the backup, merged: one row per subject, the ledger of all of them (an old row may have been purged from the newest). What was PENDING is what the newest one says: a request
 * that was withdrawn in the meantime is not brought back.
 */
export async function readErasuresSince(
  store: Pick<ErasuresExportStorePort, 'list' | 'get'>,
  passphrase: string,
  backupCreatedAt: string,
): Promise<ErasuresSince> {
  const newer = exportsSince(await store.list(), backupCreatedAt);
  const ledger = new Map<string, ErasuresPayload['ledger'][number]>();
  let pending: ErasuresPayload['pending'] = [];
  for (const { name } of newer) {
    const payload = await decodeErasures(name, await store.get(name), passphrase);
    for (const row of payload.ledger) ledger.set(`${row.kind}|${row.subjectId}`, row);
    pending = payload.pending;
  }
  return {
    ledger: [...ledger.values()],
    pending: pending.filter((request) => !ledger.has(`ACCOUNT|${request.applicantId}`)),
    files: newer.length,
    newest: newer.at(-1)?.createdAt,
  };
}

/** The names of `exports` that no backup can still need, `days` being how long a backup is kept: the ledger itself is purged after five days more. */
export const expiredExports = (names: readonly string[], now: Date, days: number): readonly string[] =>
  names.filter((name) => {
    const at = erasuresExportInstant(name);
    return at !== undefined && now.getTime() - Date.parse(at) > (days + 5) * 86_400_000;
  });
