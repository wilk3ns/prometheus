import { Readable } from 'node:stream';
import JSZip from 'jszip';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  HANDOVER_MAX_BYTES,
  HANDOVER_TTL_MS,
  archiveRoot,
  asciiSlug,
  blueprintPath,
  documentPath,
  exportExpiresAt,
  exportObjectKey,
} from '../src/modules/vault/domain/handover-archive.js';
import {
  UnsafeArchivePath,
  assertSafeArchivePath,
  localHeader,
  zipLength,
} from '../src/modules/vault/domain/zip-layout.js';
import {
  ArchiveSourceChanged,
  ArchiveTooLarge,
  planArchive,
  type ArchiveSource,
} from '../src/modules/vault/app/archive-plan.js';
import { retentionPurgeAfter } from '../src/modules/apps/domain/retention.js';
import { readStoreZip } from './support/zip-reader.js';

const collect = async (g: AsyncGenerator<Uint8Array>): Promise<Buffer> => {
  const parts: Uint8Array[] = [];
  for await (const c of g) parts.push(c);
  return Buffer.concat(parts);
};

/** An object store of fixed objects that serves each in `chunk`-byte pieces (a stream, never a whole file). */
const store = (objects: Record<string, Buffer>, chunk = 7) => ({
  reads: [] as string[],
  readCleanVault(key: string): Promise<AsyncIterable<Uint8Array>> {
    this.reads.push(key);
    const body = objects[key];
    if (body === undefined) return Promise.reject(new Error('NoSuchKey'));
    const pieces: Buffer[] = [];
    for (let i = 0; i < body.length; i += chunk) pieces.push(body.subarray(i, i + chunk));
    return Promise.resolve(Readable.from(pieces));
  },
});

const UUID = '0b6f7a52-1c4e-4d1d-9a60-0123456789ab';
const T0 = new Date('2027-01-10T10:00:00Z');
const DAY = 86_400_000;

describe('[F-16][Zip-Slip] archive paths', () => {
  it.each(['a/b.pdf', 'prometheus-handover-2027/passport-0b6f7a52.pdf', 'x.json'])('accepts %s', (p) => {
    expect(assertSafeArchivePath(p)).toBe(p);
  });
  it.each([
    '../evil',
    'a/../../evil',
    '/etc/passwd',
    'a//b',
    './a',
    'a/./b',
    'a\\b',
    'C:/x',
    'caf\u00e9.pdf',
    'a\u0000b',
    'a b',
    '',
    `${'a'.repeat(201)}`,
    '..',
  ])('CONTROL: refuses %j', (p) => {
    expect(() => assertSafeArchivePath(p)).toThrow(UnsafeArchivePath);
  });
  it('a hostile requirement code and a hostile season can never leave the archive root', () => {
    const p = documentPath('../../2027 \u202e', '../../etc/passwd\u0000', UUID, 'application/pdf');
    expect(p).toBe(`prometheus-handover-2027/etc-passwd-0b6f7a52.pdf`);
    expect(p.startsWith(`${archiveRoot('../../2027 \u202e')}/`)).toBe(true);
    expect(asciiSlug('\u00dc\u00f1\u00ee')).toBe('item'); // nothing ASCII left: a constant, never an empty name
    expect(asciiSlug('A'.repeat(100))).toHaveLength(48);
  });
  it('the path shape: root/slug-id8.ext, by MIME (an unknown MIME is .bin: nothing the applicant named reaches it)', () => {
    expect(documentPath('S2027', 'PASSPORT_BIO', UUID, 'image/jpeg')).toBe(
      'prometheus-handover-s2027/passport-bio-0b6f7a52.jpg',
    );
    expect(documentPath('S2027', 'PASSPORT_BIO', UUID, 'text/html')).toMatch(/\.bin$/);
    expect(documentPath('S2027', 'PASSPORT_BIO', UUID, 'application/pdf', 32)).toContain(
      UUID.replaceAll('-', ''),
    );
    expect(blueprintPath('S2027', UUID)).toBe('prometheus-handover-s2027/blueprint-0b6f7a52.json');
  });
  it('the export object key matches the 0017 CHECK (^export/uuid/[a-z0-9._-]{1,128}$)', () => {
    expect(exportObjectKey(UUID, 'S2027')).toMatch(/^export\/[0-9a-f-]{36}\/[a-z0-9._-]{1,128}$/);
    expect(exportObjectKey(UUID, 'S 20/27 \u00c9')).toMatch(/^export\/[0-9a-f-]{36}\/[a-z0-9._-]{1,128}$/);
  });
});

describe('[F-16] export expiry = LEAST(created + 24 h, earliest included purge_after)', () => {
  it.each<[string, Array<Date | null>, Date | null]>([
    ['no document carries a clock: 24 h', [null, null], new Date(T0.getTime() + HANDOVER_TTL_MS)],
    [
      'the earliest clock is sooner: that clock',
      [null, new Date(T0.getTime() + 5 * 3_600_000)],
      new Date(T0.getTime() + 5 * 3_600_000),
    ],
    [
      'the earliest of several clocks',
      [new Date(T0.getTime() + 9 * 3_600_000), new Date(T0.getTime() + 3 * 3_600_000)],
      new Date(T0.getTime() + 3 * 3_600_000),
    ],
    [
      'a clock later than 24 h does not extend it',
      [new Date(T0.getTime() + 40 * DAY)],
      new Date(T0.getTime() + HANDOVER_TTL_MS),
    ],
    ['a clock inside the 10-minute floor: nothing to export', [new Date(T0.getTime() + 9 * 60_000)], null],
    ['an already expired clock: nothing to export', [new Date(T0.getTime() - 60_000)], null],
  ])('%s', (_name, clocks, expected) => {
    expect(exportExpiresAt(T0, clocks)).toEqual(expected);
  });
});

describe('[F-16] STORE zip layout and the streaming archive', () => {
  const sources = (objects: Record<string, Buffer>): ArchiveSource[] => [
    {
      kind: 'BLOB',
      path: 'root/a-00000001.pdf',
      key: 'doc/a/c',
      size: (objects['doc/a/c'] as Buffer).length,
    },
    { kind: 'BYTES', path: 'root/blueprint-00000002.json', bytes: Buffer.from('{"k":1}\n') },
    { kind: 'BLOB', path: 'root/empty-00000003.pdf', key: 'doc/e/c', size: 0 },
  ];
  const objects = {
    'doc/a/c': Buffer.from('%PDF-1.7 hello handover '.repeat(40)),
    'doc/e/c': Buffer.alloc(0),
  };

  it('round trip: an independent reader recovers every path, byte, CRC-32 and the 0o644 regular-file mode; the length is exactly predicted', async () => {
    const plan = await planArchive(store(objects), sources(objects), HANDOVER_MAX_BYTES);
    const bytes = await collect(plan.stream());
    expect(bytes.length).toBe(plan.length);
    expect(bytes.length).toBe(
      zipLength(
        sources(objects).map((s) => ({ path: s.path, size: s.kind === 'BLOB' ? s.size : s.bytes.length })),
      ),
    );
    const read = readStoreZip(bytes);
    expect(read.map((e) => e.path)).toEqual([
      'root/a-00000001.pdf',
      'root/blueprint-00000002.json',
      'root/empty-00000003.pdf',
    ]);
    expect(read[0]?.data.equals(objects['doc/a/c'])).toBe(true);
    expect(read[1]?.data.toString()).toBe('{"k":1}\n');
    expect(read[2]?.data.length).toBe(0);
    for (const e of read) expect([e.method, e.mode]).toEqual([0, 0o100644]);
  });
  it('[architect M-A4 C1 M-2] a THIRD-PARTY reader (JSZip, CRC-32 checked) opens the archive: 3 entries incl. a 0-byte and a >= 1 MiB one; paths, bytes and mode 0o100644 agree, and `checkCRC32` verifies every CRC-32 (the control below proves it bites)', async () => {
    const big = Buffer.alloc(1_048_576 + 13);
    for (let i = 0; i < big.length; i += 1) big[i] = (i * 31 + 7) & 0xff;
    const blobs: Record<string, Buffer> = { 'doc/big/c': big, 'doc/e/c': Buffer.alloc(0) };
    const srcs: ArchiveSource[] = [
      { kind: 'BLOB', path: 'root/big-00000001.pdf', key: 'doc/big/c', size: big.length },
      { kind: 'BYTES', path: 'root/blueprint-00000002.json', bytes: Buffer.from('{"k":1}\n') },
      { kind: 'BLOB', path: 'root/empty-00000003.pdf', key: 'doc/e/c', size: 0 },
    ];
    const bytes = await collect((await planArchive(store(blobs, 65_536), srcs, HANDOVER_MAX_BYTES)).stream());
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
    expect(Object.keys(zip.files)).toEqual(srcs.map((s) => s.path));
    const expected = [big, Buffer.from('{"k":1}\n'), Buffer.alloc(0)];
    for (const [i, s] of srcs.entries()) {
      const entry = zip.file(s.path);
      expect(entry, s.path).not.toBeNull();
      const data = Buffer.from(await (entry as JSZip.JSZipObject).async('uint8array'));
      expect(data.equals(expected[i] as Buffer), s.path).toBe(true);
      expect((entry as JSZip.JSZipObject).unixPermissions).toBe(0o100644);
    }
  });
  it('CONTROL: one flipped CRC-32 byte in the central directory is rejected by the same third-party reader', async () => {
    const blobs = { 'doc/a/c': Buffer.from('hello handover '.repeat(8)) };
    const srcs: ArchiveSource[] = [
      {
        kind: 'BLOB',
        path: 'root/a-00000001.pdf',
        key: 'doc/a/c',
        size: (blobs['doc/a/c'] as Buffer).length,
      },
    ];
    const bytes = await collect((await planArchive(store(blobs), srcs, HANDOVER_MAX_BYTES)).stream());
    await expect(JSZip.loadAsync(bytes, { checkCRC32: true })).resolves.toBeDefined(); // the untouched archive opens
    const central = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const bad = Buffer.from(bytes);
    bad[central + 16] = (bad[central + 16] as number) ^ 0xff; // the CRC-32 field of the central header
    await expect(JSZip.loadAsync(bad, { checkCRC32: true })).rejects.toThrow(/crc/i);
  });
  it('deterministic: the same inputs give the same bytes', async () => {
    const a = await collect(
      (await planArchive(store(objects), sources(objects), HANDOVER_MAX_BYTES)).stream(),
    );
    const b = await collect(
      (await planArchive(store(objects, 3), sources(objects), HANDOVER_MAX_BYTES)).stream(),
    );
    expect(a.equals(b)).toBe(true);
  });
  it('streams: every object is read twice (CRC, then data) in pieces, and a piece is never the whole object', async () => {
    const s = store(objects, 16);
    const plan = await planArchive(s, sources(objects), HANDOVER_MAX_BYTES);
    expect(s.reads).toEqual(['doc/a/c', 'doc/e/c']);
    let largest = 0;
    for await (const chunk of plan.stream()) largest = Math.max(largest, chunk.byteLength);
    expect(largest).toBeLessThan((objects['doc/a/c'] as Buffer).length);
    expect(s.reads).toEqual(['doc/a/c', 'doc/e/c', 'doc/a/c', 'doc/e/c']);
  });
  it('size cap: the declared sizes decide BEFORE any object is read; one byte under the cap passes (control)', async () => {
    const big: ArchiveSource[] = [
      { kind: 'BLOB', path: 'r/x.pdf', key: 'doc/x/c', size: HANDOVER_MAX_BYTES },
    ];
    const s = store({});
    await expect(planArchive(s, big, HANDOVER_MAX_BYTES)).rejects.toBeInstanceOf(ArchiveTooLarge);
    expect(s.reads).toEqual([]);
    const exact = zipLength([{ path: 'r/x.pdf', size: 10 }]);
    await expect(
      planArchive(
        store({ 'doc/x/c': Buffer.alloc(10, 1) }),
        [{ kind: 'BLOB', path: 'r/x.pdf', key: 'doc/x/c', size: 10 }],
        exact,
      ),
    ).resolves.toBeDefined();
    await expect(
      planArchive(
        store({ 'doc/x/c': Buffer.alloc(10, 1) }),
        [{ kind: 'BLOB', path: 'r/x.pdf', key: 'doc/x/c', size: 10 }],
        exact - 1,
      ),
    ).rejects.toBeInstanceOf(ArchiveTooLarge);
  });
  it('the streaming counter aborts a source that grows past its measurement (the cap is enforced again on the bytes)', async () => {
    const grow: { calls: number } = { calls: 0 };
    const s = {
      readCleanVault(): Promise<AsyncIterable<Uint8Array>> {
        grow.calls += 1;
        const body = Buffer.alloc(grow.calls === 1 ? 10 : 12, 7);
        return Promise.resolve(Readable.from([body]));
      },
    };
    const plan = await planArchive(
      s,
      [{ kind: 'BLOB', path: 'r/x.pdf', key: 'k', size: 10 }],
      HANDOVER_MAX_BYTES,
    );
    await expect(collect(plan.stream())).rejects.toBeInstanceOf(ArchiveSourceChanged);
  });
  it.each([
    ['shorter than declared', Buffer.alloc(9, 1)],
    ['longer than declared', Buffer.alloc(11, 1)],
  ])('an object %s fails the plan (no archive with a wrong header)', async (_n, body) => {
    await expect(
      planArchive(
        store({ k: body }),
        [{ kind: 'BLOB', path: 'r/x.pdf', key: 'k', size: 10 }],
        HANDOVER_MAX_BYTES,
      ),
    ).rejects.toBeInstanceOf(ArchiveSourceChanged);
  });
  it('an object that changes between the CRC read and the data read (same length) fails the stream', async () => {
    let calls = 0;
    const s = {
      readCleanVault(): Promise<AsyncIterable<Uint8Array>> {
        calls += 1;
        const body = Buffer.alloc(10, calls === 1 ? 1 : 2);
        return Promise.resolve(Readable.from([body]));
      },
    };
    const plan = await planArchive(
      s,
      [{ kind: 'BLOB', path: 'r/x.pdf', key: 'k', size: 10 }],
      HANDOVER_MAX_BYTES,
    );
    await expect(collect(plan.stream())).rejects.toBeInstanceOf(ArchiveSourceChanged);
  });
  it('a vanished object fails the plan', async () => {
    await expect(
      planArchive(store({}), [{ kind: 'BLOB', path: 'r/x.pdf', key: 'gone', size: 1 }], HANDOVER_MAX_BYTES),
    ).rejects.toThrow('NoSuchKey');
  });
  it('a header can only carry a safe path (the unsafe path never reaches the bytes)', () => {
    expect(() => localHeader({ path: '../x', size: 1, crc32: crc32(Buffer.from('x')) })).toThrow(
      UnsafeArchivePath,
    );
  });
});

describe('[architect M-A4 C1 M-1] retentionPurgeAfter counts a HANDED_OVER application with a final decision as decided', () => {
  const decidedAt = new Date('2027-02-01T00:00:00Z');
  it('only handed over applications, all decided: the decided clock; undecided ones are still closed (control); a pending sibling still blocks', () => {
    expect(
      retentionPurgeAfter([{ status: 'HANDED_OVER', decisionOutcome: 'ACCEPTED', decidedAt }])?.getTime(),
    ).toBe(decidedAt.getTime() + 180 * DAY);
    expect(
      retentionPurgeAfter([{ status: 'HANDED_OVER', decisionOutcome: null, decidedAt: null }]),
    ).toBeNull();
    expect(
      retentionPurgeAfter([
        { status: 'HANDED_OVER', decisionOutcome: 'REJECTED', decidedAt },
        { status: 'COLLECTING_DOCS', decisionOutcome: null, decidedAt: null },
      ]),
    ).toBeNull();
    expect(
      retentionPurgeAfter([{ status: 'HANDED_OVER', decisionOutcome: 'WAITLISTED', decidedAt }]),
    ).toBeNull();
  });
});
