import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { S3VaultBlobReader, S3VaultBlobStore } from '../s3-vault/index.js';
import { vaultContract, type VaultHarness } from './support/vault-contract.js';

/** The shared vault contract over the S3 adapters: links are computed locally, the server-side calls go to an in-process HTTP stand-in for the store (path style). Real MinIO: `smoke:selfhost`. */
async function open(): Promise<VaultHarness> {
  const objects = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const key = decodeURIComponent(new URL(req.url ?? '/', 'http://s3').pathname.slice(1));
    if (req.method === 'PUT') {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => {
        objects.set(key, Buffer.concat(parts));
        res.writeHead(200).end();
      });
      return;
    }
    const body = objects.get(key);
    if (body === undefined) res.writeHead(404).end();
    else res.writeHead(200, { 'content-length': body.length }).end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const keys = { region: 'eu-central-1', accessKeyId: 'app', secretAccessKey: 'secret-example' };
  const store = new S3VaultBlobStore({
    ...keys,
    publicEndpoint: 'https://blob.prometheusedu.eu',
    internalEndpoint: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    sandboxEndpoint: 'https://minio-sbx:9000',
    quarantineBucket: 'quarantine',
    cleanVaultBucket: 'clean-vault',
    exportsBucket: 'exports',
  });
  const reader = new S3VaultBlobReader({
    ...keys,
    endpoint: 'https://blob.prometheusedu.eu',
    cleanVaultBucket: 'clean-vault',
  });
  return {
    store,
    reader,
    hosts: { CLIENT: 'blob.prometheusedu.eu', SANDBOX: 'minio-sbx:9000' },
    objects,
    facts: ({ searchParams: q }) => ({
      ttlSeconds: Number(q.get('X-Amz-Expires')),
      disposition: q.get('response-content-disposition'),
      responseType: q.get('response-content-type'),
      cacheControl: q.get('response-cache-control'),
      signedHeaders: (q.get('X-Amz-SignedHeaders') ?? '').split(';').filter((n) => n !== 'host' && n !== ''),
    }),
    close: async () => {
      store.destroy();
      reader.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

vaultContract('S3 (MinIO)', open);
