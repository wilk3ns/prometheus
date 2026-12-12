import { crc32 } from 'node:zlib';
import type { VaultObjectStreamPort } from '@prometheus/infra-ports';
import {
  centralHeader,
  endRecord,
  localHeader,
  MAX_ZIP_ENTRIES,
  zipLength,
  type ZipEntry,
} from '../domain/zip-layout.js';

/** What goes into an archive: a `clean-vault` object (streamed, never buffered) or a small document generated in process. */
export type ArchiveSource =
  | { readonly kind: 'BLOB'; readonly path: string; readonly key: string; readonly size: number }
  | { readonly kind: 'BYTES'; readonly path: string; readonly bytes: Uint8Array };

export class ArchiveSourceChanged extends Error {
  override readonly name = 'ArchiveSourceChanged';
  constructor() {
    super('a source object changed or vanished while the archive was built');
  }
}

export class ArchiveTooLarge extends Error {
  override readonly name = 'ArchiveTooLarge';
  constructor() {
    super('the archive exceeds its size cap');
  }
}

const sizeOf = (s: ArchiveSource): number => (s.kind === 'BLOB' ? s.size : s.bytes.byteLength);

export interface PlannedArchive {
  /** Exact length of the archive, known before the first byte is written. */
  readonly length: number;
  /** The archive's bytes, produced on demand (backpressure from the consumer); a source that differs from its measurement aborts the stream. */
  stream(): AsyncGenerator<Uint8Array>;
}

/**
 * Plans a STORE-mode archive of `sources`, in the order given (F-16, TC-19). Every `BLOB` is read TWICE from the object store, never held:
 * the first read measures its CRC-32 (a header needs it before the data), the second streams it behind that header and verifies length and CRC
 * on the fly, so an object that changed in between fails the archive instead of corrupting it. Memory is one chunk, whatever the archive size.
 * `maxBytes` is enforced before the first byte (from the declared sizes) and again while streaming.
 */
export async function planArchive(
  objects: Pick<VaultObjectStreamPort, 'readCleanVault'>,
  sources: readonly ArchiveSource[],
  maxBytes: number,
): Promise<PlannedArchive> {
  if (sources.length > MAX_ZIP_ENTRIES) throw new ArchiveTooLarge();
  const length = zipLength(sources.map((s) => ({ path: s.path, size: sizeOf(s) })));
  if (length > maxBytes) throw new ArchiveTooLarge();
  const entries: ZipEntry[] = [];
  for (const s of sources) {
    if (s.kind === 'BYTES') {
      entries.push({ path: s.path, size: s.bytes.byteLength, crc32: crc32(s.bytes) });
      continue;
    }
    let crc = 0;
    let seen = 0;
    for await (const chunk of await objects.readCleanVault(s.key)) {
      crc = crc32(chunk, crc);
      seen += chunk.byteLength;
      if (seen > s.size) throw new ArchiveSourceChanged();
    }
    if (seen !== s.size) throw new ArchiveSourceChanged();
    entries.push({ path: s.path, size: s.size, crc32: crc });
  }
  return {
    length,
    async *stream() {
      let written = 0;
      const emit = (b: Uint8Array): Uint8Array => {
        written += b.byteLength;
        if (written > maxBytes) throw new ArchiveTooLarge();
        return b;
      };
      const offsets: number[] = [];
      for (const [i, s] of sources.entries()) {
        const entry = entries[i] as ZipEntry;
        offsets.push(written);
        yield emit(localHeader(entry));
        if (s.kind === 'BYTES') {
          yield emit(s.bytes);
          continue;
        }
        let crc = 0;
        let seen = 0;
        for await (const chunk of await objects.readCleanVault(s.key)) {
          crc = crc32(chunk, crc);
          seen += chunk.byteLength;
          if (seen > entry.size) throw new ArchiveSourceChanged();
          yield emit(chunk);
        }
        if (seen !== entry.size || crc !== entry.crc32) throw new ArchiveSourceChanged();
      }
      const centralOffset = written;
      for (const [i, entry] of entries.entries()) yield emit(centralHeader(entry, offsets[i] as number));
      yield emit(endRecord(entries.length, written - centralOffset, centralOffset));
      if (written !== length) throw new ArchiveSourceChanged();
    },
  };
}
