import { RestError, type ContainerClient } from '@azure/storage-blob';
import { describe, expect, it } from 'vitest';
import { AzureBlobEraserAdapter } from '../azure/azure-blob-store.js';

/**
 * [T5-H5] The production blob eraser (Azure) against a fake `ContainerClient`: present / absent objects, snapshot
 * deletion, prefix listing and the "complete across pages" contract of `BlobEraserPort.listKeys` (real Azure: T8).
 */
interface FakeOptions {
  readonly present?: ReadonlySet<string>;
  readonly blobs?: readonly string[];
  readonly pageSize?: number;
  readonly failOn?: string;
}

function fakeContainer(o: FakeOptions = {}) {
  const deleted: Array<{ key: string; deleteSnapshots: unknown }> = [];
  const listed: Array<{ prefix: string | undefined; pages: number }> = [];
  const container = {
    containerName: 'clean-vault',
    getBlockBlobClient: (key: string) => ({
      deleteIfExists: (opts: { deleteSnapshots?: unknown }) => {
        if (o.failOn === key)
          return Promise.reject(new RestError('server busy', { statusCode: 503, code: 'ServerBusy' }));
        deleted.push({ key, deleteSnapshots: opts.deleteSnapshots });
        return Promise.resolve({ succeeded: o.present?.has(key) === true });
      },
    }),
    // the SDK pages internally (a continuation token per page) and yields blob by blob: the fake does the same
    listBlobsFlat: (opts: { prefix?: string }) => {
      const entry = { prefix: opts.prefix, pages: 0 };
      listed.push(entry);
      const all = (o.blobs ?? []).filter((k) => opts.prefix === undefined || k.startsWith(opts.prefix));
      const pageSize = o.pageSize ?? 5000;
      return (async function* () {
        for (let i = 0; i < all.length; i += pageSize) {
          entry.pages += 1;
          await Promise.resolve();
          for (const name of all.slice(i, i + pageSize)) yield { name };
        }
      })();
    },
  };
  return { container: container as unknown as ContainerClient, deleted, listed };
}

describe('[T5-H5] AzureBlobEraserAdapter', () => {
  it('takes the bucket from the container name', () => {
    expect(new AzureBlobEraserAdapter(fakeContainer().container).bucket).toBe('clean-vault');
  });

  it('deleteObject: a present blob is DELETED (snapshots included), a missing one is ABSENT (idempotent)', async () => {
    const fake = fakeContainer({ present: new Set(['doc/a/out.pdf']) });
    const adapter = new AzureBlobEraserAdapter(fake.container);
    expect(await adapter.deleteObject('doc/a/out.pdf')).toBe('DELETED');
    expect(await adapter.deleteObject('doc/a/missing.pdf')).toBe('ABSENT');
    expect(fake.deleted).toEqual([
      { key: 'doc/a/out.pdf', deleteSnapshots: 'include' },
      { key: 'doc/a/missing.pdf', deleteSnapshots: 'include' },
    ]);
  });

  it('deleteObject: a vendor failure is not swallowed (the drainer must retry it)', async () => {
    const fake = fakeContainer({ failOn: 'doc/a/out.pdf' });
    await expect(
      new AzureBlobEraserAdapter(fake.container).deleteObject('doc/a/out.pdf'),
    ).rejects.toBeInstanceOf(RestError);
  });

  it('listKeys: only the keys under the prefix, in lexical order', async () => {
    const fake = fakeContainer({ blobs: ['doc/b/2', 'doc/a/9', 'doc/a/1', 'doc/ab/1'] });
    expect(await new AzureBlobEraserAdapter(fake.container).listKeys('doc/a/')).toEqual([
      'doc/a/1',
      'doc/a/9',
    ]);
    expect(fake.listed).toMatchObject([{ prefix: 'doc/a/' }]);
  });

  it('listKeys: complete across vendor pages (2500 keys over 5 pages of 500), none dropped, none duplicated', async () => {
    const keys = Array.from(
      { length: 2500 },
      (_, i) => `doc/d/preview-${String(2499 - i).padStart(4, '0')}.png`,
    );
    const fake = fakeContainer({ blobs: keys, pageSize: 500 });
    const out = await new AzureBlobEraserAdapter(fake.container).listKeys('doc/d/');
    expect(fake.listed[0]?.pages).toBe(5);
    expect(out).toHaveLength(2500);
    expect(new Set(out).size).toBe(2500);
    expect(out).toEqual([...keys].sort());
  });
});
