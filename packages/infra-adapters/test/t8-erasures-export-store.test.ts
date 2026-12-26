import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AzureBlobErasuresExportStore } from '../azure/index.js';
import { FsErasuresExportStore } from '../fs-erasures/index.js';
import { fakeBlobAccount } from './azure-blob-fake.js';
import { erasuresExportContract } from './support/erasures-export-contract.js';

const work = mkdtempSync(join(tmpdir(), 'erasures-store-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let folders = 0;
const folder = (): string => mkdtempSync(join(work, `${String((folders += 1))}-`));

erasuresExportContract('a folder', () => {
  const dir = folder();
  return Promise.resolve({
    store: new FsErasuresExportStore(dir),
    plant: (name) => Promise.resolve(writeFileSync(join(dir, name), 'planted')),
  });
});

erasuresExportContract('Azure Blob', () => {
  const account = fakeBlobAccount();
  return Promise.resolve({
    store: new AzureBlobErasuresExportStore(account.service.getContainerClient('erasures-export')),
    plant: (name) =>
      Promise.resolve(void account.objects.set(`erasures-export/${name}`, Buffer.from('planted'))),
  });
});

describe('[ENG-T8 P17.3] the folder', () => {
  it('that is missing is an error (a mount that failed), not an empty store', async () => {
    await expect(new FsErasuresExportStore(join(work, 'nowhere')).list()).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('a write that fails leaves nothing behind', async () => {
    const dir = folder();
    const notBytes = {} as Uint8Array;
    await expect(
      new FsErasuresExportStore(dir).put('erasures-20270110T030000Z.enc', notBytes),
    ).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });
});
