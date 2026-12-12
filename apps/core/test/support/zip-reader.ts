import { crc32 } from 'node:zlib';

/**
 * A strict, independent reader of the STORE-mode archives the Stage 8 handover writes (it shares no code with `vault/domain/zip-layout.ts`):
 * it finds the end record, walks the central directory, and checks every local header, size and CRC-32 against it. A malformed archive throws.
 */
export interface ReadEntry {
  readonly path: string;
  readonly mode: number;
  readonly method: number;
  readonly data: Buffer;
}

export function readStoreZip(zip: Uint8Array): ReadEntry[] {
  const b = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const endAt = b.length - 22;
  if (endAt < 0 || b.readUInt32LE(endAt) !== 0x06054b50)
    throw new Error('no end record at the end of the archive');
  const count = b.readUInt16LE(endAt + 10);
  if (b.readUInt16LE(endAt + 8) !== count) throw new Error('entry counts differ');
  const centralSize = b.readUInt32LE(endAt + 12);
  const centralOffset = b.readUInt32LE(endAt + 16);
  if (centralOffset + centralSize !== endAt)
    throw new Error('the central directory does not end at the end record');
  const entries: ReadEntry[] = [];
  let at = centralOffset;
  let expectedLocal = 0;
  for (let i = 0; i < count; i += 1) {
    if (b.readUInt32LE(at) !== 0x02014b50) throw new Error('bad central signature');
    const flags = b.readUInt16LE(at + 8);
    const method = b.readUInt16LE(at + 10);
    const crc = b.readUInt32LE(at + 16);
    const csize = b.readUInt32LE(at + 20);
    const usize = b.readUInt32LE(at + 24);
    const nameLen = b.readUInt16LE(at + 28);
    const extraLen = b.readUInt16LE(at + 30);
    const commentLen = b.readUInt16LE(at + 32);
    const mode = b.readUInt32LE(at + 38) >>> 16;
    const local = b.readUInt32LE(at + 42);
    const path = b.subarray(at + 46, at + 46 + nameLen).toString('latin1');
    if (flags !== 0 || method !== 0 || csize !== usize) throw new Error(`${path}: not a plain STORE entry`);
    if (local !== expectedLocal) throw new Error(`${path}: entries are not contiguous`);
    if (b.readUInt32LE(local) !== 0x04034b50) throw new Error(`${path}: bad local signature`);
    const lName = b.readUInt16LE(local + 26);
    const lExtra = b.readUInt16LE(local + 28);
    if (
      b.readUInt32LE(local + 14) !== crc ||
      b.readUInt32LE(local + 18) !== csize ||
      b.readUInt32LE(local + 22) !== usize ||
      b.subarray(local + 30, local + 30 + lName).toString('latin1') !== path
    )
      throw new Error(`${path}: local and central headers differ`);
    const start = local + 30 + lName + lExtra;
    const data = b.subarray(start, start + usize);
    if (crc32(data) !== crc) throw new Error(`${path}: CRC-32 mismatch`);
    expectedLocal = start + usize;
    entries.push({ path, mode, method, data });
    at += 46 + nameLen + extraLen + commentLen;
  }
  if (expectedLocal !== centralOffset) throw new Error('the data does not end at the central directory');
  return entries;
}
