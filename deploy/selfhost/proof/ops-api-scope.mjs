// T8 P8b: the judges of the ops-api scope proof (pure; `test/ops-api-scope.test.ts` holds their failing controls) and the reader of the runner's output. Used by `test/ops-api-scope.docker.test.ts` and by the smoke.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SCOPE_RUNNER = readFileSync(
  fileURLToPath(new URL('ops-api-scope-runner.mjs', import.meta.url)),
  'utf8',
);
export const PROBE_BUCKETS = ['quarantine', 'clean-vault', 'exports', 'wiki-snapshots'];
export const PROBE_OBJECT = 'p8b-scope/object';

/** The script (for the store's administrator toolbox) that puts the probed object in every bucket, and the one that removes everything under the probe prefix. */
export const SEED_SCRIPT = PROBE_BUCKETS.map(
  (bucket) => `printf 'p8b-scope' | mc --quiet pipe root/${bucket}/${PROBE_OBJECT} >/dev/null`,
).join('\n');
export const UNSEED_SCRIPT = PROBE_BUCKETS.map(
  (bucket) => `mc --quiet rm --recursive --force root/${bucket}/p8b-scope/ >/dev/null 2>&1 || true`,
).join('\n');

export function parseScope(output) {
  const lines = output.split('\n');
  const after = (word) =>
    lines.filter((line) => line.startsWith(`${word} `)).map((line) => line.slice(word.length + 1));
  const inventory = after('INVENTORY')[0];
  return {
    inventory: inventory === undefined ? undefined : JSON.parse(inventory),
    access: after('ACCESS').map((line) => JSON.parse(line)),
    publicLink: after('PUBLIC_LINK')[0],
  };
}

/** Environment names that carry an object-store credential other than the ops-read user's, or a database administrator. */
const FORBIDDEN_ENV =
  /^(MINIO_|AWS_)|^(S3_ACCESS_KEY_ID|S3_APP_USER|S3_CURATOR_USER|DATABASE_URL|PG_ADMIN_PASSWORD|PGPASSWORD)$/;

/**
 * The mounted secrets and the environment against what the service's row allows. `allowedFiles` = the secret names of the service; `forbidden` = `{ name, sha256 }` of every secret of the stack that is NOT
 * one of them: its bytes may appear neither as a file (under any name) nor as an environment value.
 * @returns {string[]} problems; empty = in scope
 */
export function judgeInventory({ inventory, allowedFiles, requiredFiles, forbidden }) {
  if (inventory === undefined) return ['no inventory: the runner did not run'];
  const problems = [];
  const names = inventory.files.map((file) => file.name);
  for (const name of names)
    if (!allowedFiles.includes(name)) problems.push(`secret file outside the row: ${name}`);
  for (const name of requiredFiles) if (!names.includes(name)) problems.push(`secret file missing: ${name}`);
  const byHash = new Map(forbidden.map((entry) => [entry.sha256, entry.name]));
  for (const file of inventory.files)
    if (byHash.has(file.sha256))
      problems.push(`file ${file.name} holds the value of ${byHash.get(file.sha256)}`);
  for (const variable of inventory.env) {
    if (byHash.has(variable.sha256))
      problems.push(`variable ${variable.name} holds the value of ${byHash.get(variable.sha256)}`);
    if (FORBIDDEN_ENV.test(variable.name)) problems.push(`variable ${variable.name} is not for this service`);
    if (variable.urlPassword) problems.push(`variable ${variable.name} is a URL with a password`);
  }
  return problems;
}

/** The container's mounts (`docker inspect .Mounts`) against the row of the one service table: its own volumes and the volumes it reads, the volumes read-only, nothing else. */
export function judgeMounts({ mounts, row, project }) {
  const expected = [...row.volumes.map((volume) => volume.name), ...row.reads].map(
    (name) => `${project}_${name}`,
  );
  const problems = [];
  const seen = mounts.filter((mount) => mount.Type !== 'tmpfs');
  for (const mount of seen) {
    if (mount.Type !== 'volume' || !expected.includes(mount.Name))
      problems.push(
        `mount outside the row: ${mount.Type} ${mount.Name ?? mount.Source} at ${mount.Destination}`,
      );
    else if (mount.RW !== false) problems.push(`mount ${mount.Name} is writable`);
  }
  for (const name of expected)
    if (!seen.some((mount) => mount.Name === name)) problems.push(`mount missing: ${name}`);
  return problems;
}

/** The store access of the ops-read user: GET on `clean-vault` (through a presigned link) and nothing else at all. A row that neither succeeded nor was refused is a problem. */
export function judgeAccess(rows) {
  const problems = [];
  for (const bucket of PROBE_BUCKETS)
    for (const op of ['get', 'list', 'put', 'delete']) {
      const expected = bucket === 'clean-vault' && op === 'get';
      const row = rows.find((r) => r.bucket === bucket && r.op === op);
      if (row === undefined) problems.push(`${bucket} ${op}: not probed`);
      else if (row.allowed !== expected)
        problems.push(
          `${bucket} ${op}: expected ${expected ? 'allowed' : 'refused'}, got ${row.allowed === null ? 'no answer' : row.allowed ? 'allowed' : 'refused'} (${String(row.status)})`,
        );
    }
  return problems;
}

function docker(args, input) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    ...(input === undefined ? {} : { input }),
  });
  return { code: result.status ?? 1, out: result.stdout ?? '', err: result.stderr ?? '' };
}

/** `{ name, sha256 }` of every secret file of the stack's volumes, read in a network-less, read-only container. Public certificates are not secrets and are left out. */
export function secretHashes({ project, volumes, image, name }) {
  const result = docker([
    'run',
    '--rm',
    '--name',
    name,
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'DAC_READ_SEARCH',
    '--user',
    '0:0',
    ...volumes.flatMap((volume) => ['-v', `${project}_${volume}:/vol/${volume}:ro`]),
    '--entrypoint',
    'sh',
    image,
    '-c',
    'for f in $(find /vol -type f); do printf "@@%s\\n" "${f##*/}"; cat "$f"; printf "\\n"; done',
  ]);
  if (result.code !== 0) throw new Error(`cannot read the volumes: ${result.err.slice(-300)}`);
  return result.out
    .split(/^@@/m)
    .filter(Boolean)
    .map((chunk) => ({
      name: chunk.slice(0, chunk.indexOf('\n')),
      text: chunk.slice(chunk.indexOf('\n') + 1).trim(),
    }))
    .filter((file) => file.text !== '' && !file.text.startsWith('-----BEGIN CERTIFICATE'))
    .map((file) => ({ name: file.name, sha256: createHash('sha256').update(file.text).digest('hex') }));
}

/** Runs the runner inside the RUNNING container `container` as the store user named by `userEnv` / `keyFile`, and reads the container's mounts. */
export function probeContainer({ container, userEnv, keyFile }) {
  const run = docker(
    [
      'exec',
      '-i',
      // how a process inside the network reaches the store, and the CA it trusts: the probe's own, not settings of the service (the ops-api signs links for the public host and connects nowhere)
      '-e',
      'S3_INTERNAL_ENDPOINT=https://minio:9000',
      '-e',
      'S3_CA_PATH=/run/prometheus/pki/stack-ca.pem',
      '-e',
      `PROBE_USER_ENV=${userEnv}`,
      '-e',
      `PROBE_KEY_FILE=${keyFile}`,
      '-e',
      `PROBE_OBJECT=${PROBE_OBJECT}`,
      container,
      'node',
      '--input-type=module',
      '-',
    ],
    SCOPE_RUNNER,
  );
  const inspected = docker(['inspect', container, '--format', '{{json .Mounts}}']);
  return {
    ...parseScope(run.out),
    mounts: inspected.code === 0 ? JSON.parse(inspected.out) : [],
    code: run.code,
    output: `${run.out}\n${run.err}`,
  };
}
