import { describe, expect, it } from 'vitest';
import { S3VaultBlobStore } from '../s3-vault/index.js';
import { S3VaultBlobStore as DevVaultStore } from '../local/index.js';

/** [ADR-S-T8-02][F-10] the three endpoints: a presign is signed for the host of its audience, and nothing else. Presigning makes no request, so no store is needed. */
const base = {
  region: 'eu-west-1',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret-example',
  quarantineBucket: 'quarantine',
  cleanVaultBucket: 'clean',
  exportsBucket: 'exports',
} as const;
const three = {
  ...base,
  publicEndpoint: 'https://blob.prometheusedu.localhost:9443',
  internalEndpoint: 'https://minio:9000',
  sandboxEndpoint: 'https://minio-sbx:9000',
} as const;

describe('S3VaultBlobStore presign hosts', () => {
  it('a CLIENT presign carries the public host, a SANDBOX presign the sandbox host, never the internal one', async () => {
    const store = new S3VaultBlobStore(three);
    const at = (audience: 'CLIENT' | 'SANDBOX') =>
      ({ audience, bucket: 'quarantine', key: 'k1', ttlSeconds: 60 }) as const;
    const read = async (audience: 'CLIENT' | 'SANDBOX') => new URL(await store.presignGet(at(audience))).host;
    const write = async (audience: 'CLIENT' | 'SANDBOX') =>
      new URL((await store.presignPut(at(audience))).url).host;
    expect(await write('CLIENT')).toBe('blob.prometheusedu.localhost:9443');
    expect(await read('CLIENT')).toBe('blob.prometheusedu.localhost:9443');
    expect(await write('SANDBOX')).toBe('minio-sbx:9000');
    expect(await read('SANDBOX')).toBe('minio-sbx:9000');
    store.destroy();
  });

  it('refuses a CA path with an http endpoint (the CA belongs to https only)', () => {
    expect(
      () =>
        new S3VaultBlobStore({
          ...three,
          internalEndpoint: 'http://minio:9000',
          caPath: 'C:/not/read/before/check.pem',
        }),
    ).toThrow(/https/);
  });

  it('the dev shim keeps the two-endpoint shape: one endpoint serves as public and internal', () => {
    const store = new DevVaultStore({
      ...base,
      endpoint: 'http://localhost:9000',
      sandboxEndpoint: 'http://minio:9000',
    });
    store.destroy();
  });
});
