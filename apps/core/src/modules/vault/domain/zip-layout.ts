/**
 * The byte layout of a STORE-mode ZIP archive (PKWARE APPNOTE 4.3), as pure functions. Every size and CRC is known before a byte of an
 * entry is written (no data descriptors, no ZIP64, no extra fields), so the archive's total length is known up front and a streaming
 * writer never needs to seek, buffer or rewrite a header. Entry times are fixed (1980-01-01): the same inputs give the same bytes.
 *
 * Zip-Slip defence lives here too: {@link assertSafeArchivePath} is the only way a path reaches a header.
 */

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
/** 1980-01-01 00:00:00 in MS-DOS date / time. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
/** Version made by: Unix (3), spec 3.0 (30): the external attributes carry a Unix mode. */
const MADE_BY = (3 << 8) | 30;
const NEEDED = 10;
/** `0o100644 << 16`: a regular file, `rw-r--r--`. */
const EXTERNAL_ATTRS = (0o100644 << 16) >>> 0;

export const LOCAL_HEADER_BYTES = 30;
export const CENTRAL_HEADER_BYTES = 46;
export const END_RECORD_BYTES = 22;
/** One archive holds at most this many entries (the end record's 16-bit count; no ZIP64). */
export const MAX_ZIP_ENTRIES = 0xfffe;
/** One entry is at most this long (32-bit sizes; no ZIP64). */
export const MAX_ZIP_ENTRY_BYTES = 0xffff_ffff;

export class UnsafeArchivePath extends Error {
  override readonly name = 'UnsafeArchivePath';
}

const PATH_CHARS = /^[A-Za-z0-9._\-/]+$/;

/** ASCII-only, relative, `/`-separated, no empty / `.` / `..` segment, at most 200 characters: the only paths a header may carry. */
export function assertSafeArchivePath(path: string): string {
  const segments = path.split('/');
  if (
    path.length === 0 ||
    path.length > 200 ||
    !PATH_CHARS.test(path) ||
    path.includes('..') ||
    segments.some((s) => s === '' || s === '.')
  )
    throw new UnsafeArchivePath('the archive path is not a safe relative ASCII path');
  return path;
}

export interface ZipEntry {
  readonly path: string;
  /** Bytes of the entry's data. */
  readonly size: number;
  /** CRC-32 of the entry's data (unsigned). */
  readonly crc32: number;
}

/** Total length of the archive of `entries` (in the order given): local headers and data, the central directory, the end record. */
export function zipLength(entries: ReadonlyArray<Pick<ZipEntry, 'path' | 'size'>>): number {
  let total = END_RECORD_BYTES;
  for (const e of entries) {
    const name = Buffer.byteLength(assertSafeArchivePath(e.path), 'ascii');
    total += LOCAL_HEADER_BYTES + name + e.size + CENTRAL_HEADER_BYTES + name;
  }
  return total;
}

export function localHeader(entry: ZipEntry): Buffer {
  assertEntry(entry);
  const name = Buffer.from(entry.path, 'ascii');
  const b = Buffer.alloc(LOCAL_HEADER_BYTES + name.length);
  b.writeUInt32LE(SIG_LOCAL, 0);
  b.writeUInt16LE(NEEDED, 4);
  b.writeUInt16LE(0, 6); // flags: ASCII name, no data descriptor
  b.writeUInt16LE(0, 8); // method 0: STORE
  b.writeUInt16LE(DOS_TIME, 10);
  b.writeUInt16LE(DOS_DATE, 12);
  b.writeUInt32LE(entry.crc32 >>> 0, 14);
  b.writeUInt32LE(entry.size, 18);
  b.writeUInt32LE(entry.size, 22);
  b.writeUInt16LE(name.length, 26);
  b.writeUInt16LE(0, 28);
  name.copy(b, LOCAL_HEADER_BYTES);
  return b;
}

export function centralHeader(entry: ZipEntry, localOffset: number): Buffer {
  assertEntry(entry);
  const name = Buffer.from(entry.path, 'ascii');
  const b = Buffer.alloc(CENTRAL_HEADER_BYTES + name.length);
  b.writeUInt32LE(SIG_CENTRAL, 0);
  b.writeUInt16LE(MADE_BY, 4);
  b.writeUInt16LE(NEEDED, 6);
  b.writeUInt16LE(0, 8);
  b.writeUInt16LE(0, 10);
  b.writeUInt16LE(DOS_TIME, 12);
  b.writeUInt16LE(DOS_DATE, 14);
  b.writeUInt32LE(entry.crc32 >>> 0, 16);
  b.writeUInt32LE(entry.size, 20);
  b.writeUInt32LE(entry.size, 24);
  b.writeUInt16LE(name.length, 28);
  b.writeUInt16LE(0, 30); // extra
  b.writeUInt16LE(0, 32); // comment
  b.writeUInt16LE(0, 34); // disk
  b.writeUInt16LE(0, 36); // internal attributes
  b.writeUInt32LE(EXTERNAL_ATTRS, 38);
  b.writeUInt32LE(localOffset, 42);
  name.copy(b, CENTRAL_HEADER_BYTES);
  return b;
}

export function endRecord(count: number, centralSize: number, centralOffset: number): Buffer {
  const b = Buffer.alloc(END_RECORD_BYTES);
  b.writeUInt32LE(SIG_END, 0);
  b.writeUInt16LE(count, 8);
  b.writeUInt16LE(count, 10);
  b.writeUInt32LE(centralSize, 12);
  b.writeUInt32LE(centralOffset, 16);
  return b;
}

function assertEntry(entry: ZipEntry): void {
  assertSafeArchivePath(entry.path);
  if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_ZIP_ENTRY_BYTES)
    throw new RangeError('a ZIP entry is 0..4 GiB');
}
