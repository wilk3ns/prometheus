// T8 P8b: what one RUNNING service container holds and can do with the object store. Handed to `node --input-type=module -` on standard input INSIDE the container (`docker exec` / `compose run`), so it sees
// exactly the mounted secrets and the environment of that service and uses the compiled adapters of its own image. It prints no secret value: files and environment values leave only as SHA-256.
//   PROBE_USER_ENV  the name of the variable that holds the store user (the ops-api: S3_OPS_READ_USER)
//   PROBE_KEY_FILE  the secret file that holds that user's key
//   PROBE_OBJECT    the key of an object the administrator put in every bucket beforehand
// Lines: `INVENTORY <json>`, `ACCESS <json>` per operation, `PUBLIC_LINK <url>` (the link a person would get: the service's own public endpoint).
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { get } from 'node:https';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SECRETS = '/run/prometheus/secrets';
const BUCKETS = ['quarantine', 'clean-vault', 'exports', 'wiki-snapshots'];
const sha256 = (text) => createHash('sha256').update(text.trim()).digest('hex');
const need = (name) => {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
};

const hasUrlPassword = (value) => {
  try {
    return new URL(value).password !== '';
  } catch {
    return false;
  }
};
const files = readdirSync(SECRETS)
  .filter((name) => statSync(`${SECRETS}/${name}`).isFile())
  .map((name) => ({ name, sha256: sha256(readFileSync(`${SECRETS}/${name}`, 'utf8')) }));
const env = Object.entries(process.env).map(([name, value]) => ({
  name,
  sha256: sha256(value ?? ''),
  urlPassword: hasUrlPassword(value ?? ''),
}));
console.log(`INVENTORY ${JSON.stringify({ files, env })}`);

const adapters = '@prometheus/infra-adapters/s3-vault';
const { S3VaultBlobReader } = await import(adapters);
// the SDK is a dependency of the adapter package, not of the application: resolve it from where the adapter lives
const require = createRequire(fileURLToPath(import.meta.resolve(adapters)));
const {
  S3Client,
  ListObjectsV2Command,
  PutObjectCommand,
  DeleteObjectCommand,
} = require('@aws-sdk/client-s3');
const { Agent } = require('node:https');

const ca = readFileSync(need('S3_CA_PATH'));
const endpoint = need('S3_INTERNAL_ENDPOINT');
const region = process.env.S3_REGION ?? 'eu-central-1';
const identity = {
  accessKeyId: need(need('PROBE_USER_ENV')),
  secretAccessKey: readFileSync(`${SECRETS}/${need('PROBE_KEY_FILE')}`, 'utf8').trim(),
};
const object = need('PROBE_OBJECT');
const readerFor = (at, bucket) =>
  new S3VaultBlobReader({ endpoint: at, region, ...identity, cleanVaultBucket: bucket });
const linkOf = (at, bucket) =>
  readerFor(at, bucket).readLink({
    key: object,
    ttlSeconds: 60,
    filename: 'probe.pdf',
    mime: 'application/pdf',
  });

const fetchLink = (url) =>
  new Promise((resolve) => {
    get(url, { ca }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode, body, headers: response.headers }));
    }).on('error', (error) => resolve({ status: 0, body: error.code ?? error.message, headers: {} }));
  });

const client = new S3Client({
  endpoint,
  region,
  forcePathStyle: true,
  credentials: identity,
  requestHandler: { httpsAgent: new Agent({ ca }) },
});
const access = (bucket, op, allowed, status) =>
  console.log(`ACCESS ${JSON.stringify({ bucket, op, allowed, status })}`);
const attempt = async (bucket, op, command) => {
  try {
    await client.send(command);
    access(bucket, op, true, 200);
  } catch (error) {
    const status = error.$metadata?.httpStatusCode ?? 0;
    // only a refusal by the store counts as refused; a network or TLS failure is neither and turns the row red
    access(bucket, op, status === 403 ? false : null, status);
  }
};

for (const bucket of BUCKETS) {
  const read = await fetchLink(await linkOf(endpoint, bucket));
  const served =
    read.status === 200 &&
    read.body === 'p8b-scope' &&
    String(read.headers['content-disposition']).startsWith('attachment');
  access(bucket, 'get', served ? true : read.status === 403 ? false : null, read.status);
  await attempt(bucket, 'list', new ListObjectsV2Command({ Bucket: bucket }));
  await attempt(
    bucket,
    'put',
    new PutObjectCommand({ Bucket: bucket, Key: `p8b-scope/put-${randomUUID()}`, Body: 'x' }),
  );
  await attempt(
    bucket,
    'delete',
    new DeleteObjectCommand({ Bucket: bucket, Key: `p8b-scope/absent-${randomUUID()}` }),
  );
}
if (process.env.S3_ENDPOINT !== undefined)
  console.log(`PUBLIC_LINK ${await linkOf(process.env.S3_ENDPOINT, 'clean-vault')}`);
client.destroy();
