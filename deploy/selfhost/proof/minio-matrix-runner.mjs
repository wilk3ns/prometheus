// T8 P6-3: the data-plane half of the allow/deny matrix. It runs INSIDE a throwaway container of the stack's own `core` image (its pruned tree carries the AWS SDK the application uses), on the stack's `data` network,
// as uid 65532 so that it can read `secrets_minio_init`, and is handed to `node` on standard input (nothing of it is baked into an image). It signs every request as the real user with the real key from the file, over
// TLS verified against the stack CA (NODE_EXTRA_CA_CERTS), and prints one JSON line per row (`ROW {...}`) and a `SUMMARY`. It never prints a key. Exit 0 only when every row is as the ADR table says.
//
// The EXPECTATIONS below are written out from ADR-S-T8-06 (the "MinIO" table), NOT read from the policy files: a policy file that drifts from the ADR makes rows red, it does not move the target.
import { createRequire } from 'node:module';
import { readFileSync, realpathSync } from 'node:fs';

const need = (name) => {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
};
const ENDPOINT = need('MATRIX_ENDPOINT');
const SECRETS = '/run/prometheus/secrets';
const require_ = createRequire(
  `${realpathSync('/app/node_modules/@prometheus/infra-adapters')}/package.json`,
);
const S3 = require_('@aws-sdk/client-s3');
const { getSignedUrl } = require_('@aws-sdk/s3-request-presigner');

const BUCKETS = ['quarantine', 'clean-vault', 'exports', 'wiki-snapshots'];
const USERS = {
  app: { id: need('S3_APP_USER'), key: 's3_app_secret_access_key' },
  curator: { id: need('S3_CURATOR_USER'), key: 's3_curator_secret_access_key' },
  'ops-read': { id: need('S3_OPS_READ_USER'), key: 's3_ops_read_secret_access_key' },
};
/** ADR-S-T8-06: what each user may do to the OBJECTS of each bucket. A cell not listed is denied. */
const ALLOWED = {
  app: Object.fromEntries(
    ['quarantine', 'clean-vault', 'exports'].map((b) => [b, ['LIST', 'GET', 'HEAD', 'PUT', 'DELETE']]),
  ),
  curator: { 'wiki-snapshots': ['GET', 'HEAD', 'PUT'] },
  'ops-read': { 'clean-vault': ['GET', 'HEAD'] },
  anonymous: {},
};
const OBJECT_OPS = ['LIST', 'GET', 'HEAD', 'PUT', 'DELETE'];
const BUCKET_OPS = [
  'DELETE_BUCKET',
  'PUT_LIFECYCLE',
  'GET_LIFECYCLE',
  'PUT_BUCKET_POLICY',
  'GET_BUCKET_POLICY',
];
const allowedFor = (user, bucket, op) => (ALLOWED[user]?.[bucket] ?? []).includes(op);

const client = (user) =>
  new S3.S3Client({
    endpoint: ENDPOINT,
    region: 'eu-central-1',
    forcePathStyle: true,
    maxAttempts: 1,
    // the same two switches the application's own presigning client sets (S3VaultBlobStore): a URL carries no checksum parameter
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: {
      accessKeyId: USERS[user].id,
      secretAccessKey: readFileSync(`${SECRETS}/${USERS[user].key}`, 'utf8').trim(),
    },
  });
const clients = Object.fromEntries(Object.keys(USERS).map((u) => [u, client(u)]));

const rows = [];
const classify = (status) =>
  status >= 200 && status < 300 ? 'allow' : status === 403 ? 'deny' : `other:${String(status)}`;
function record(user, bucket, op, expect, status, detail = '') {
  const got = classify(status);
  const row = {
    user,
    bucket,
    op,
    expect,
    got,
    status,
    ok: got === expect,
    ...(detail === '' ? {} : { detail }),
  };
  rows.push(row);
  console.log(`ROW ${JSON.stringify(row)}`);
  return row;
}
/** Runs one SDK call as `user`; the HTTP status of the answer (a refusal is an error carrying one). */
async function call(user, command) {
  try {
    const out = await clients[user].send(command);
    return { status: out.$metadata.httpStatusCode ?? 0, out };
  } catch (error) {
    return { status: error?.$metadata?.httpStatusCode ?? 0, error: String(error?.name ?? error) };
  }
}
const raw = async (method, path, body) => {
  const response = await fetch(`${ENDPOINT}${path}`, { method, ...(body === undefined ? {} : { body }) });
  await response.arrayBuffer();
  return response.status;
};

const SEED = 'matrix/seed';
const BODY = 'prometheus-p63-matrix';
const objectCommand = (op, bucket, key) =>
  ({
    LIST: () => new S3.ListObjectsV2Command({ Bucket: bucket, Prefix: 'matrix/' }),
    GET: () => new S3.GetObjectCommand({ Bucket: bucket, Key: SEED }),
    HEAD: () => new S3.HeadObjectCommand({ Bucket: bucket, Key: SEED }),
    PUT: () => new S3.PutObjectCommand({ Bucket: bucket, Key: key, Body: BODY }),
    DELETE: () => new S3.DeleteObjectCommand({ Bucket: bucket, Key: key }),
  })[op]();
const bucketCommand = (op, bucket) =>
  ({
    DELETE_BUCKET: () => new S3.DeleteBucketCommand({ Bucket: bucket }),
    PUT_LIFECYCLE: () =>
      new S3.PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: {
          Rules: [
            {
              ID: 'p63-never',
              Status: 'Enabled',
              Filter: { Prefix: 'p63-never/' },
              Expiration: { Days: 3650 },
            },
          ],
        },
      }),
    GET_LIFECYCLE: () => new S3.GetBucketLifecycleConfigurationCommand({ Bucket: bucket }),
    PUT_BUCKET_POLICY: () =>
      new S3.PutBucketPolicyCommand({
        Bucket: bucket,
        Policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: ['*'] },
              Action: ['s3:GetBucketLocation'],
              Resource: [`arn:aws:s3:::${bucket}`],
            },
          ],
        }),
      }),
    GET_BUCKET_POLICY: () => new S3.GetBucketPolicyCommand({ Bucket: bucket }),
  })[op]();

// ---- 0. the seeds: only the users the ADR lets write do it, so a wrong policy shows as a failed seed and not as a hole
const seeders = [
  ['app', 'quarantine'],
  ['app', 'clean-vault'],
  ['app', 'exports'],
  ['curator', 'wiki-snapshots'],
];
for (const [user, bucket] of seeders) {
  const seeded = await call(user, objectCommand('PUT', bucket, SEED));
  if (seeded.status !== 200) {
    console.log(`SEED_FAILED ${user} ${bucket} ${String(seeded.status)} ${seeded.error ?? ''}`);
    console.log(`SUMMARY ${JSON.stringify({ rows: rows.length, failed: 1, seeded: false })}`);
    process.exit(1);
  }
}

// ---- 1. objects: every user x bucket x operation (direct, signed by the user)
for (const user of Object.keys(USERS))
  for (const bucket of BUCKETS)
    for (const op of OBJECT_OPS) {
      const result = await call(
        user,
        objectCommand(op, bucket, `matrix/${op === 'DELETE' ? 'del' : 'put'}-${user}`),
      );
      const row = record(
        user,
        bucket,
        op,
        allowedFor(user, bucket, op) ? 'allow' : 'deny',
        result.status,
        result.error,
      );
      if (op === 'GET' && row.expect === 'allow' && row.ok) {
        const body = await result.out.Body.transformToString();
        if (body !== BODY)
          record(user, bucket, 'GET_BODY', 'allow', 500, 'the bytes read are not the bytes written');
      }
    }

// ---- 2. buckets: administration is denied to every user (a non-empty bucket answers 409 if the delete were ALLOWED, so 403 is the only green)
for (const user of Object.keys(USERS))
  for (const bucket of BUCKETS)
    for (const op of BUCKET_OPS)
      record(user, bucket, op, 'deny', (await call(user, bucketCommand(op, bucket))).status);
for (const user of Object.keys(USERS)) {
  const created = await call(user, new S3.CreateBucketCommand({ Bucket: 'p63-matrix-extra' }));
  record(user, 'p63-matrix-extra', 'CREATE_BUCKET', 'deny', created.status);
  if (created.status === 200) await call(user, new S3.DeleteBucketCommand({ Bucket: 'p63-matrix-extra' }));
  // MinIO answers a bucket listing with the buckets the caller may reach, not with a refusal: the row is "refused" for a user with no bucket-level right, and "bounded" (200 with EXACTLY the buckets the ADR
  // lets it list, never wiki-snapshots) for the user who has one. Anything else is red.
  const listed = await call(user, new S3.ListBucketsCommand({}));
  const names = (listed.out?.Buckets ?? []).map((bucket) => bucket.Name).sort();
  const reachable = user === 'app' ? ['clean-vault', 'exports', 'quarantine'] : [];
  if (reachable.length === 0) record(user, '-', 'LIST_BUCKETS', 'deny', listed.status);
  else
    record(
      user,
      '-',
      'LIST_BUCKETS',
      'allow',
      JSON.stringify(names) === JSON.stringify(reachable) ? 200 : 0,
      `got ${names.join(',')}`,
    );
}

// ---- 3. anonymous: no signature at all, on every bucket
for (const bucket of BUCKETS) {
  record('anonymous', bucket, 'LIST', 'deny', await raw('GET', `/${bucket}?list-type=2`));
  record('anonymous', bucket, 'GET', 'deny', await raw('GET', `/${bucket}/${SEED}`));
  record('anonymous', bucket, 'HEAD', 'deny', await raw('HEAD', `/${bucket}/${SEED}`));
  record('anonymous', bucket, 'PUT', 'deny', await raw('PUT', `/${bucket}/matrix/put-anonymous`, BODY));
  record('anonymous', bucket, 'DELETE', 'deny', await raw('DELETE', `/${bucket}/matrix/del-anonymous`));
  record('anonymous', bucket, 'PUT_BUCKET_POLICY', 'deny', await raw('PUT', `/${bucket}?policy`, '{}'));
}
record('anonymous', 'p63-matrix-extra', 'CREATE_BUCKET', 'deny', await raw('PUT', '/p63-matrix-extra'));

// ---- 4. presigned URLs: a URL carries the power of the user who signed it and no more; it is used here with NO credential at all
for (const user of Object.keys(USERS))
  for (const bucket of BUCKETS) {
    const get = await getSignedUrl(clients[user], new S3.GetObjectCommand({ Bucket: bucket, Key: SEED }), {
      expiresIn: 60,
    });
    record(
      `${user}:presigned`,
      bucket,
      'GET',
      allowedFor(user, bucket, 'GET') ? 'allow' : 'deny',
      await raw('GET', get.slice(ENDPOINT.length)),
    );
    const put = await getSignedUrl(
      clients[user],
      new S3.PutObjectCommand({ Bucket: bucket, Key: `matrix/presigned-${user}` }),
      {
        expiresIn: 60,
      },
    );
    record(
      `${user}:presigned`,
      bucket,
      'PUT',
      allowedFor(user, bucket, 'PUT') ? 'allow' : 'deny',
      await raw('PUT', put.slice(ENDPOINT.length), BODY),
    );
  }
{
  // a URL signed for one object is not valid for another (here: the bucket is swapped), and a URL does not outlive its expiry
  const url = await getSignedUrl(clients.app, new S3.GetObjectCommand({ Bucket: 'quarantine', Key: SEED }), {
    expiresIn: 60,
  });
  record(
    'app:presigned',
    'exports',
    'GET_SWAPPED',
    'deny',
    await raw('GET', url.slice(ENDPOINT.length).replace('/quarantine/', '/exports/')),
  );
  record(
    'app:presigned',
    'quarantine',
    'GET_SWAPPED_ALLOWED_CONTROL',
    'allow',
    await raw('GET', url.slice(ENDPOINT.length)),
  );
  const brief = await getSignedUrl(
    clients.app,
    new S3.GetObjectCommand({ Bucket: 'quarantine', Key: SEED }),
    { expiresIn: 1 },
  );
  await new Promise((resolve) => setTimeout(resolve, 2500));
  record(
    'app:presigned',
    'quarantine',
    'GET_EXPIRED',
    'deny',
    await raw('GET', brief.slice(ENDPOINT.length)),
  );
}

// ---- 5. tidy what the matrix wrote where the ADR lets the same user delete it (the curator may not delete: its two keys stay in wiki-snapshots)
for (const bucket of ['quarantine', 'clean-vault', 'exports'])
  for (const key of [SEED, 'matrix/put-app', 'matrix/presigned-app'])
    await call('app', new S3.DeleteObjectCommand({ Bucket: bucket, Key: key }));

const failed = rows.filter((row) => !row.ok);
console.log(`SUMMARY ${JSON.stringify({ rows: rows.length, failed: failed.length, seeded: true })}`);
process.exit(failed.length === 0 ? 0 : 1);
