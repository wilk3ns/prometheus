// T8 P6-3: the s3-vault adapters' contract against THIS MinIO, as the APPLICATION user, with the compiled adapters of the stack's own `core` image (the code the core runs, not a copy). It is handed to `node` on
// standard input inside a throwaway container of that image on the stack's `data` network (uid 65532, `secrets_minio_init` and `pki_public` read-only, NODE_EXTRA_CA_CERTS = the stack CA). The options are the ones
// `apps/core/src/composition/prod.ts` builds: the internal endpoint is `https://minio:9000`, the sandbox's is the same name, the browser's is the public `blob.` name (presign only: it is signed, never called).
// One line per check, `CONTRACT <name> PASS|FAIL`; exit 0 only when every check passed.
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

const need = (name) => {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
};
const { S3BlobEraserAdapter, S3BlobStoreAdapter, S3VaultBlobStore } =
  await import('@prometheus/infra-adapters/s3-vault');
const SECRETS = '/run/prometheus/secrets';
const key = (file) => readFileSync(`${SECRETS}/${file}`, 'utf8').trim();
const CA = '/run/prometheus/pki/stack-ca.pem';
const INTERNAL = 'https://minio:9000';
const REGION = 'eu-central-1';

const app = {
  region: REGION,
  accessKeyId: need('S3_APP_USER'),
  secretAccessKey: key('s3_app_secret_access_key'),
  caPath: CA,
};
const curator = {
  region: REGION,
  accessKeyId: need('S3_CURATOR_USER'),
  secretAccessKey: key('s3_curator_secret_access_key'),
  caPath: CA,
};
const store = new S3VaultBlobStore({
  ...app,
  publicEndpoint: 'https://blob.prometheusedu.localhost:9443',
  internalEndpoint: INTERNAL,
  sandboxEndpoint: INTERNAL,
  quarantineBucket: 'quarantine',
  cleanVaultBucket: 'clean-vault',
  exportsBucket: 'exports',
});
const blob = (bucket, who = app) => new S3BlobStoreAdapter({ ...who, endpoint: INTERNAL, bucket });
const eraser = (bucket) => new S3BlobEraserAdapter({ ...app, endpoint: INTERNAL, bucket });

let failed = 0;
async function check(name, run) {
  try {
    await run();
    console.log(`CONTRACT ${name} PASS`);
  } catch (error) {
    failed += 1;
    console.log(
      `CONTRACT ${name} FAIL ${String(error?.name ?? '')} ${String(error?.message ?? error).slice(0, 200)}`,
    );
  }
}
const equal = (a, b, what) => {
  if (a !== b) throw new Error(`${what}: expected ${String(b)}, got ${String(a)}`);
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function* chunks(bytes, size) {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}
async function drain(iterable) {
  const parts = [];
  for await (const part of iterable) parts.push(Buffer.from(part));
  return Buffer.concat(parts);
}
async function over(url, init) {
  const response = await fetch(url, init);
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
}
const run = randomUUID().slice(0, 8);
const payload = Buffer.from(`prometheus p63 contract ${run} `.repeat(200));

await check(
  'vault-store: a SANDBOX presigned PUT (declared type and length are signed) stores the object, head() sees its size',
  async () => {
    const k = `contract/${run}/upload`;
    const url = await store.presign({
      audience: 'SANDBOX',
      bucket: 'quarantine',
      op: 'PUT',
      key: k,
      ttlSeconds: 60,
      contentType: 'application/pdf',
      contentLength: payload.length,
    });
    equal(new URL(url).host, 'minio:9000', 'the sandbox URL host');
    const put = await over(url, {
      method: 'PUT',
      body: payload,
      headers: { 'content-type': 'application/pdf' },
    });
    equal(put.status, 200, 'presigned PUT status');
    equal((await store.head('quarantine', k))?.sizeBytes, payload.length, 'head size');
    // the signed length binds: a body of another length is refused
    const refused = await over(url, {
      method: 'PUT',
      body: Buffer.concat([payload, Buffer.from('x')]),
      headers: { 'content-type': 'application/pdf' },
    });
    if (refused.status < 400) throw new Error(`a longer body was accepted (${String(refused.status)})`);
  },
);

await check('vault-store: a SANDBOX presigned GET returns the stored bytes', async () => {
  const k = `contract/${run}/upload`;
  const url = await store.presign({
    audience: 'SANDBOX',
    bucket: 'quarantine',
    op: 'GET',
    key: k,
    ttlSeconds: 60,
  });
  const got = await over(url, {});
  equal(got.status, 200, 'presigned GET status');
  equal(sha(got.bytes), sha(payload), 'bytes');
});

await check(
  'vault-store: a CLIENT presign is signed for the public blob host, never the internal one',
  async () => {
    const url = new URL(
      await store.presign({
        audience: 'CLIENT',
        bucket: 'clean-vault',
        op: 'GET',
        key: 'contract/x',
        ttlSeconds: 60,
        downloadName: 'a.pdf',
      }),
    );
    equal(url.host, 'blob.prometheusedu.localhost:9443', 'client URL host');
    equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host', 'signed headers');
    equal(url.searchParams.get('x-amz-checksum-crc32'), null, 'no checksum parameter in the URL');
  },
);

await check(
  'vault-store: putExport streams a body of the declared length into exports; head() sees it; it is readable back',
  async () => {
    const k = `contract/${run}/export.zip`;
    await store.putExport(k, chunks(payload, 777), payload.length);
    equal((await store.head('exports', k))?.sizeBytes, payload.length, 'head size');
    const url = await store.presign({
      audience: 'SANDBOX',
      bucket: 'exports',
      op: 'GET',
      key: k,
      ttlSeconds: 60,
    });
    equal(sha((await over(url, {})).bytes), sha(payload), 'bytes');
  },
);

await check('vault-store: readCleanVault streams the bytes of a clean-vault object', async () => {
  const k = `contract/${run}/clean`;
  equal(await blob('clean-vault').putIfAbsent(k, payload, 'application/pdf'), 'CREATED', 'put');
  equal(sha(await drain(await store.readCleanVault(k))), sha(payload), 'bytes');
});

await check(
  'vault-store: head() of a key that is not there is undefined (404 is visible: the user may list the bucket)',
  async () => {
    equal(await store.head('quarantine', `contract/${run}/absent`), undefined, 'absent head');
  },
);

await check(
  'blob-store: putIfAbsent is CREATED then EXISTS with the first bytes kept; get of a missing key is undefined; listKeys is prefix-scoped',
  async () => {
    const quarantine = blob('quarantine');
    const k = `contract/${run}/once`;
    equal(await quarantine.putIfAbsent(k, Buffer.from('first'), 'text/plain'), 'CREATED', 'first put');
    equal(await quarantine.putIfAbsent(k, Buffer.from('second'), 'text/plain'), 'EXISTS', 'second put');
    equal(Buffer.from(await quarantine.get(k)).toString(), 'first', 'kept bytes');
    equal(await quarantine.get(`contract/${run}/nothing`), undefined, 'missing get');
    const keys = await quarantine.listKeys(`contract/${run}/`);
    if (!keys.includes(k) || keys.some((x) => !x.startsWith(`contract/${run}/`)))
      throw new Error(`listKeys: ${keys.join(',')}`);
  },
);

await check(
  'eraser: deleteObject answers DELETED for a present key and ABSENT for a missing one, in quarantine, clean-vault and exports',
  async () => {
    for (const [bucket, k] of [
      ['quarantine', `contract/${run}/upload`],
      ['clean-vault', `contract/${run}/clean`],
      ['exports', `contract/${run}/export.zip`],
    ]) {
      equal(await eraser(bucket).deleteObject(k), 'DELETED', `${bucket} first delete`);
      equal(await eraser(bucket).deleteObject(k), 'ABSENT', `${bucket} second delete`);
    }
    await eraser('quarantine').deleteObject(`contract/${run}/once`);
  },
);

await check(
  'least privilege through the adapters: the application user is refused on wiki-snapshots (403), through put and through get',
  async () => {
    const other = blob('wiki-snapshots');
    for (const attempt of [
      () => other.putIfAbsent(`contract/${run}/x`, Buffer.from('x'), 'text/plain'),
      () => other.get(`contract/${run}/x`),
    ]) {
      let status = 0;
      try {
        await attempt();
      } catch (error) {
        status = error?.$metadata?.httpStatusCode ?? 0;
      }
      equal(status, 403, 'status');
    }
  },
);

await check(
  'curator through the same adapter: putIfAbsent CREATED then EXISTS and a read of its own key work on wiki-snapshots, and the curator cannot touch quarantine',
  async () => {
    const snapshots = blob('wiki-snapshots', curator);
    const k = `contract/${run}/snapshot`;
    equal(await snapshots.putIfAbsent(k, Buffer.from('raw'), 'text/html'), 'CREATED', 'first put');
    equal(await snapshots.putIfAbsent(k, Buffer.from('other'), 'text/html'), 'EXISTS', 'second put');
    equal(Buffer.from(await snapshots.get(k)).toString(), 'raw', 'read back');
    let status = 0;
    try {
      await blob('quarantine', curator).get(`contract/${run}/x`);
    } catch (error) {
      status = error?.$metadata?.httpStatusCode ?? 0;
    }
    equal(status, 403, 'curator on quarantine');
  },
);

{
  // not a pass/fail: the ADR gives the curator Get and Put and no ListBucket, so MinIO answers a read of a missing key with 403, not 404; the adapter's `undefined` for a missing key cannot happen for the curator
  let outcome = 'returned a value';
  try {
    const value = await blob('wiki-snapshots', curator).get(`contract/${run}/missing`);
    outcome = value === undefined ? 'returned undefined (a clean "absent")' : outcome;
  } catch (error) {
    outcome = `threw ${String(error?.name ?? 'an error')} (HTTP ${String(error?.$metadata?.httpStatusCode ?? error?.cause?.$metadata?.httpStatusCode ?? 'unknown')})`;
  }
  console.log(
    `FINDING curator get of a missing key: the adapter ${outcome}; the adapter reports "absent" only for a 404`,
  );
}

store.destroy();
console.log(`SUMMARY ${JSON.stringify({ failed })}`);
process.exit(failed === 0 ? 0 : 1);
