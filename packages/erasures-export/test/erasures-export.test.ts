import { describe, expect, it } from 'vitest';
import type { ErasuresExportStorePort } from '@prometheus/infra-ports';
import { deriveKey, encryptStream, newHeader, serialiseHeader } from '../src/crypto.js';
import {
  decodeErasures,
  encodeErasures,
  erasuresFileName,
  expiredExports,
  exportRefusal,
  parsePayload,
  readErasuresSince,
  serialisePayload,
  type ErasuresPayload,
  type LedgerRow,
  type PendingErasure,
} from '../src/index.js';

/** [ENG-T8 P17.3][ADR-S-T8-08][GDPR Art. 17] the file of the erasure export: what it holds, who can read it, and what a restore takes from several of them. */
const PASSPHRASE = 'correct horse battery staple';
const BACKUP = '2027-01-10T03:00:00.500Z';
const id = (n: number): string => `00000000-0000-4000-8000-00000000000${String(n)}`;
const row = (n: number, kind: LedgerRow['kind'] = 'ACCOUNT'): LedgerRow => ({
  kind,
  subjectId: id(n),
  erasedAt: '2027-01-11 10:00:00.123456+00',
});
const waiting = (n: number): PendingErasure => ({
  applicantId: id(n),
  requestedAt: '2027-01-08 09:00:00.500000+00',
});

class Exports implements Pick<ErasuresExportStorePort, 'list' | 'get'> {
  readonly files = new Map<string, Uint8Array>();
  async add(at: string, payload: ErasuresPayload, passphrase = PASSPHRASE): Promise<string> {
    const { name, bytes } = await encodeErasures(payload, passphrase, new Date(at));
    this.files.set(name, bytes);
    return name;
  }
  list = () =>
    Promise.resolve(
      [...this.files.keys()].sort().map((name) => ({
        name,
        createdAt: name.replace(
          /^erasures-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\.enc$/,
          '$1-$2-$3T$4:$5:$6.000Z',
        ),
      })),
    );
  get = (name: string) => {
    const bytes = this.files.get(name);
    return bytes === undefined ? Promise.reject(new Error('no such file')) : Promise.resolve(bytes);
  };
}

describe('[ENG-T8 P17.3] one export', () => {
  const payload: ErasuresPayload = { ledger: [row(1), row(2, 'ART9_DOCUMENT')], pending: [waiting(3)] };

  it('comes back as it went in, instants unchanged, and shows no identifier to who has no passphrase', async () => {
    const at = new Date('2027-01-11T03:00:00.900Z');
    const { name, bytes } = await encodeErasures(payload, PASSPHRASE, at);
    expect(name).toBe('erasures-20270111T030000Z.enc');
    expect(await decodeErasures(name, bytes, PASSPHRASE)).toEqual(payload);
    const plain = Buffer.from(bytes).toString('latin1');
    for (const subject of [id(1), id(2), id(3)]) expect(plain).not.toContain(subject);
  });

  it('is refused by name with another passphrase, a flipped byte, a cut end, or under the name of another day', async () => {
    const { name, bytes } = await encodeErasures(payload, PASSPHRASE, new Date('2027-01-11T03:00:00Z'));
    const flipped = Uint8Array.from(bytes);
    flipped[flipped.length - 20] = (flipped[flipped.length - 20] ?? 0) ^ 1;
    for (const [as, held, passphrase] of [
      [name, bytes, 'a different passphrase!!'],
      [name, flipped, PASSPHRASE],
      [name, bytes.subarray(0, bytes.length - 5), PASSPHRASE],
      ['erasures-20270112T030000Z.enc', bytes, PASSPHRASE],
      [name, new Uint8Array(), PASSPHRASE],
    ] as const)
      await expect(decodeErasures(as, held, passphrase)).rejects.toMatchObject({
        code: 'ERASURES_EXPORT_UNREADABLE',
        exportName: as,
      });
  });

  it('an export written before P17.3 (version 1, the ledger as a bare list) is still read', async () => {
    const at = new Date('2027-01-11T03:00:00Z');
    const header = newHeader('erasures', at);
    const key = await deriveKey(PASSPHRASE, header);
    const cipher = encryptStream(key, 'erasures.json');
    cipher.end(Buffer.from(JSON.stringify([row(1)])));
    const body: Buffer[] = [];
    for await (const chunk of cipher) body.push(chunk as Buffer);
    const bytes = Buffer.concat([Buffer.from(serialiseHeader(header)), ...body]);
    expect(await decodeErasures(erasuresFileName(at), bytes, PASSPHRASE)).toEqual({
      ledger: [row(1)],
      pending: [],
    });
  });

  it('one instant is one text, however many zeros of its fraction the writer dropped', () => {
    const read = (erasedAt: string): string | undefined =>
      parsePayload(JSON.stringify([{ ...row(1), erasedAt }])).ledger[0]?.erasedAt;
    expect(read('2027-01-11 10:00:00.12+00')).toBe('2027-01-11 10:00:00.120000+00');
    expect(read('2027-01-11 10:00:00+00')).toBe('2027-01-11 10:00:00.000000+00');
    expect(read('2027-01-11 10:00:00.123456-03:30')).toBe('2027-01-11 10:00:00.123456-03:30');
  });

  it('holds only rows of its shape, in both directions', () => {
    const bad = [
      { ledger: [{ ...row(1), subjectId: "x'; DROP" }], pending: [] },
      { ledger: [{ ...row(1), erasedAt: 'yesterday' }], pending: [] },
      { ledger: [], pending: [{ applicantId: id(1), requestedAt: '' }] },
    ];
    for (const payloadOf of bad) {
      expect(() => serialisePayload(payloadOf)).toThrow();
      expect(() => parsePayload(JSON.stringify({ version: 2, ...payloadOf }))).toThrow();
    }
    expect(() => parsePayload(JSON.stringify({ version: 3, ledger: [], pending: [] }))).toThrow('version');
    expect(parsePayload(serialisePayload(payload))).toEqual(payload);
  });
});

describe('[ENG-T8 P17.3] what a restore takes from the exports newer than its backup', () => {
  it('merges their ledgers, one row per subject; what waits is what the newest one says, without who was erased', async () => {
    const store = new Exports();
    await store.add('2027-01-10T03:00:00Z', { ledger: [row(9)], pending: [] }); // older than the backup
    await store.add('2027-01-11T03:00:00Z', { ledger: [row(1)], pending: [waiting(4), waiting(5)] });
    await store.add('2027-01-12T03:00:00Z', { ledger: [row(2), row(3)], pending: [waiting(5), waiting(1)] });
    expect(await readErasuresSince(store, PASSPHRASE, BACKUP)).toEqual({
      ledger: [row(1), row(2), row(3)],
      pending: [waiting(5)],
      files: 2,
      newest: '2027-01-12T03:00:00.000Z',
    });
  });

  it('CONTROL: with none newer there is no newest, which is refused as missing', async () => {
    const store = new Exports();
    await store.add('2027-01-10T03:00:00Z', { ledger: [row(9)], pending: [waiting(1)] });
    const since = await readErasuresSince(store, PASSPHRASE, BACKUP);
    expect(since).toEqual({ ledger: [], pending: [], files: 0, newest: undefined });
    expect(exportRefusal(since.newest, new Date(BACKUP))).toBe('ERASURES_EXPORT_MISSING');
  });

  it('one that cannot be read stops the whole: it is never skipped', async () => {
    const store = new Exports();
    const name = await store.add('2027-01-11T03:00:00Z', { ledger: [row(1)], pending: [] }, 'x'.repeat(20));
    await store.add('2027-01-12T03:00:00Z', { ledger: [row(1)], pending: [] });
    await expect(readErasuresSince(store, PASSPHRASE, BACKUP)).rejects.toMatchObject({ exportName: name });
  });

  it('the newest may be 48 hours old, not more', () => {
    const newest = '2027-01-12T03:00:00.000Z';
    expect(exportRefusal(newest, new Date('2027-01-14T03:00:00Z'))).toBeUndefined();
    expect(exportRefusal(newest, new Date('2027-01-14T03:00:01Z'))).toBe('ERASURES_EXPORT_STALE');
  });

  it('an export goes five days after the last backup that could need it, and only an export goes', () => {
    const names = ['erasures-20270101T000000Z.enc', 'erasures-20270103T000000Z.enc', 'notes.txt'];
    expect(expiredExports(names, new Date('2027-02-06T00:00:00Z'), 30)).toEqual([names[0]]);
  });
});
