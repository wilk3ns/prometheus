import { describe, expect, it } from 'vitest';
import {
  AzureVaultBlobReader,
  AzureVaultBlobStore,
  SasTtlExceededError,
  type AzureVaultStoreOptions,
} from '../azure/index.js';
import { ACCOUNT, ACCOUNT_URL, fakeBlobAccount, type FakeBlobAccount } from './azure-blob-fake.js';
import { vaultContract } from './support/vault-contract.js';

const PUBLIC = 'https://blob.prometheusedu.eu';
/** A whole second: an expiry is written with second precision. */
const T0 = Date.UTC(2027, 0, 27, 10, 0, 0);
const NAMES = { quarantineBucket: 'quarantine', cleanVaultBucket: 'clean-vault', exportsBucket: 'exports' };
const storeOver = (account: FakeBlobAccount, now: () => number = () => T0): AzureVaultBlobStore => {
  const options: AzureVaultStoreOptions = {
    service: account.service,
    publicEndpoint: PUBLIC,
    accountEndpoint: ACCOUNT_URL,
    ...NAMES,
    now,
  };
  return new AzureVaultBlobStore(options);
};

vaultContract('Azure Blob', () => {
  const account = fakeBlobAccount();
  return Promise.resolve({
    store: storeOver(account),
    reader: new AzureVaultBlobReader({
      service: account.service,
      publicEndpoint: PUBLIC,
      cleanVaultBucket: 'clean-vault',
      now: () => T0,
    }),
    hosts: { CLIENT: 'blob.prometheusedu.eu', SANDBOX: `${ACCOUNT}.blob.core.windows.net` },
    objects: account.objects,
    put: (url, headers, body) => Promise.resolve(account.putByLink(url, headers, body)),
    facts: ({ searchParams: q }) => ({
      ttlSeconds: (Date.parse(q.get('se') ?? '') - T0) / 1000,
      disposition: q.get('rscd'),
      responseType: q.get('rsct'),
      cacheControl: q.get('rscc'),
      signedHeaders: (q.get('srh') ?? '').split(',').filter((n) => n !== ''),
    }),
    close: () => Promise.resolve(),
  });
});

describe('[ADR-S-T8-09] the user-delegation SAS', () => {
  const get = {
    bucket: 'clean-vault',
    key: 'doc/d1/c1',
    ttlSeconds: 60,
    audience: 'CLIENT',
  } as const;
  const put = { ...get, bucket: 'quarantine' } as const;
  const putUrl = async (store: AzureVaultBlobStore, over: object = {}): Promise<string> =>
    (await store.presignPut({ ...put, ...over })).url;
  const query = async (url: Promise<string>): Promise<URLSearchParams> => new URL(await url).searchParams;

  it('is https only, one blob, read or write and nothing else, signed with a delegation key (never an account key)', async () => {
    const store = storeOver(fakeBlobAccount());
    const read = await query(store.presignGet(get));
    expect([read.get('spr'), read.get('sr'), read.get('sp'), read.get('sks')]).toEqual([
      'https',
      'b',
      'r',
      'b',
    ]);
    expect(read.get('skoid')).toMatch(/^[0-9a-f-]{36}$/);
    expect((await query(putUrl(store))).get('sp')).toBe('w');
  });

  it('SAS_TTL_EXCEEDED: over five minutes is refused by name before a key is asked for (control: 300 signs)', async () => {
    const account = fakeBlobAccount();
    const store = storeOver(account);
    for (const ttlSeconds of [301, 0, -1, 1.5]) {
      const error: unknown = await store.presignGet({ ...get, ttlSeconds }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SasTtlExceededError);
      expect((error as SasTtlExceededError).code).toBe('SAS_TTL_EXCEEDED');
    }
    expect(account.requests).toEqual([]);
    await expect(store.presignGet({ ...get, ttlSeconds: 300 })).resolves.toContain('sig=');
  });

  it('the signature covers the blob name, the content type and the size: changing one changes it', async () => {
    const store = storeOver(fakeBlobAccount());
    const sig = async (over: object): Promise<string | null> =>
      (await query(putUrl(store, { contentType: 'application/pdf', contentLength: 10, ...over }))).get('sig');
    const base = await sig({});
    expect(await sig({}), 'CONTROL: the same request signs the same').toBe(base);
    for (const over of [{ key: 'doc/d1/c2' }, { contentType: 'text/html' }, { contentLength: 11 }])
      expect(await sig(over)).not.toBe(base);
  });

  it('[ADR-S-T8-17] an upload without `x-ms-blob-type` is a 400: the link says so, a SAS does not carry it (control: with it, 201)', async () => {
    const account = fakeBlobAccount();
    const link = await storeOver(account).presignPut({ ...put, contentType: 'application/pdf' });
    expect(link.headers).toEqual({ 'content-type': 'application/pdf', 'x-ms-blob-type': 'BlockBlob' });
    const send = (headers: Record<string, string>): number =>
      account.putByLink(new URL(link.url), headers, Buffer.from('x'));
    expect(send({ 'content-type': 'application/pdf' })).toBe(400);
    expect(account.objects.size).toBe(0);
    expect(send({ ...link.headers })).toBe(201);
  });

  it('keeps one delegation key for its hour and renews it before a link could outlive it', async () => {
    const account = fakeBlobAccount();
    let now = T0;
    const store = storeOver(account, () => now);
    await Promise.all([store.presignGet(get), store.presignPut(put)]);
    now += 45 * 60_000;
    await store.presignGet(get);
    expect(account.delegationKeys).toHaveLength(1);
    now += 6 * 60_000;
    const late = await query(store.presignGet({ ...get, ttlSeconds: 300 }));
    expect(account.delegationKeys).toHaveLength(2);
    expect(Date.parse(late.get('se') ?? '')).toBeLessThan(Date.parse(late.get('ske') ?? ''));
  });

  it('a refused delegation key fails that link and is not kept', async () => {
    const account = fakeBlobAccount();
    const store = storeOver(account);
    account.failNextKey = 403;
    await expect(store.presignGet(get)).rejects.toMatchObject({ statusCode: 403 });
    await expect(store.presignGet(get)).resolves.toContain('sig=');
  });

  it('a key with spaces, a hash or a question mark stays one path', async () => {
    const url = new URL(await storeOver(fakeBlobAccount()).presignGet({ ...get, key: 'doc/a b#c?d' }));
    expect(url.pathname).toBe('/clean-vault/doc/a%20b%23c%3Fd');
  });
});

describe('[F-16] an export that is not exactly its declared size leaves no object', () => {
  async function* bytes(n: number): AsyncGenerator<Uint8Array> {
    await Promise.resolve();
    yield new Uint8Array(n);
  }
  it.each([3, 5])('declared 4, sent %i', async (n) => {
    const account = fakeBlobAccount();
    await expect(storeOver(account).putExport('e.zip', bytes(n), 4)).rejects.toThrow();
    expect([...account.objects.keys()]).toEqual([]);
  });
});
