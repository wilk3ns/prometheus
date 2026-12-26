// T8 P6-3: the orchestrator of the object-store proofs, used by `test/minio.docker.test.ts`, by the smoke and by the upgrade proof. It runs throwaway containers (named `prometheus-probe-p8b-*`, removed by exact name)
// on a stack's `data` network that mount `<project>_secrets_minio_init` and `<project>_pki_public` read-only as uid 65532 and are given their program on STANDARD INPUT:
//   data plane      minio-matrix-runner.mjs      core image   every user x bucket x operation, presigned URLs, anonymous
//   administration  minio-admin-plane.sh         MinIO image  policies, users, configuration, public buckets: all refused
//   contract        minio-contract-runner.mjs    core image   the compiled s3-vault adapters as the application user
//   root toolbox    `root(...)`                  MinIO image  the administrator's `mc`, for the readback of the server's state and for the controls that change it
// Only the project's own volumes and network are touched; no key is ever an argument or an environment value, and none is printed.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const SOURCE = {
  matrix: readFileSync(here('minio-matrix-runner.mjs'), 'utf8'),
  admin: readFileSync(here('minio-admin-plane.sh'), 'utf8'),
  contract: readFileSync(here('minio-contract-runner.mjs'), 'utf8'),
};
export const BUCKETS = ['quarantine', 'clean-vault', 'exports', 'wiki-snapshots'];
export const USER_NAMES = Object.freeze({
  S3_APP_USER: 'prometheus-app',
  S3_CURATOR_USER: 'prometheus-curator',
  S3_OPS_READ_USER: 'prometheus-ops-read',
});
/** The development stack's policy: every action on every bucket. The control that turns the deny rows red. */
export const DEV_POLICY = JSON.stringify({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Action: ['s3:*'],
      Resource: BUCKETS.flatMap((bucket) => [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`]),
    },
  ],
});

const PROBE_NAME = /^prometheus-probe-p8b[a-z0-9-]*$/;
function docker(args, input) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    ...(input === undefined ? {} : { input }),
  });
  return { code: result.status ?? 1, out: result.stdout ?? '', err: result.stderr ?? '' };
}

/** One throwaway container of the stack: no capability, read-only root, its two read-only volumes, a name that is ours, removed by that exact name. */
function proofContainer({ project, name, image, entrypoint, args, input, env = {} }) {
  if (!PROBE_NAME.test(name))
    throw new Error(`refused: the container name ${name} is not a prometheus-probe-p8b name`);
  docker(['rm', '-f', name]);
  const settings = { ...USER_NAMES, ...env };
  const result = docker(
    [
      'run',
      '--rm',
      '-i',
      '--name',
      name,
      '--network',
      `${project}_data`,
      '--user',
      '65532:65532',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--tmpfs',
      '/tmp:rw,size=32m,mode=1777',
      '-v',
      `${project}_secrets_minio_init:/run/prometheus/secrets:ro`,
      '-v',
      `${project}_pki_public:/run/prometheus/pki:ro`,
      '-e',
      'NODE_EXTRA_CA_CERTS=/run/prometheus/pki/stack-ca.pem',
      '-e',
      'MATRIX_ENDPOINT=https://minio:9000',
      ...Object.entries(settings).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      '--entrypoint',
      entrypoint,
      image,
      ...args,
    ],
    input,
  );
  docker(['rm', '-f', name]);
  return result;
}

const rowsOf = (text) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('ROW '))
    .map((line) => JSON.parse(line.slice(4)));

/**
 * The allow/deny matrix of the three users on the four buckets. `{ rows, failed, output }`: a row is red when what MinIO did is not what the ADR table says.
 * @param {{ project: string, coreImage: string, minioImage: string, tag?: string }} options
 */
export function runMatrix({ project, coreImage, minioImage, tag = 'm' }) {
  const data = proofContainer({
    project,
    name: `prometheus-probe-p8b-${tag}-data`,
    image: coreImage,
    entrypoint: 'node',
    args: ['--input-type=module', '-'],
    input: SOURCE.matrix,
  });
  const admin = proofContainer({
    project,
    name: `prometheus-probe-p8b-${tag}-admin`,
    image: minioImage,
    entrypoint: '/usr/bin/bash',
    args: ['-s'],
    input: SOURCE.admin,
  });
  const rows = [...rowsOf(data.out), ...rowsOf(admin.out)];
  return {
    rows,
    failed: rows.filter((row) => !row.ok),
    seeded: !data.out.includes('SEED_FAILED'),
    exit: { data: data.code, admin: admin.code },
    output: `${data.out}\n${data.err}\n${admin.out}\n${admin.err}`,
  };
}

/** The adapters' contract as the application user: `{ lines, failed, code }`. */
export function runContract({ project, coreImage, tag = 'c' }) {
  const result = proofContainer({
    project,
    name: `prometheus-probe-p8b-${tag}-contract`,
    image: coreImage,
    entrypoint: 'node',
    args: ['--input-type=module', '-'],
    input: SOURCE.contract,
  });
  const lines = result.out.split('\n').filter((line) => /^(CONTRACT|FINDING|SUMMARY) /.test(line));
  return {
    lines,
    failed: lines.filter((line) => line.startsWith('CONTRACT ') && line.includes(' FAIL')),
    code: result.code,
    output: `${result.out}\n${result.err}`,
  };
}

const ROOT_PRELUDE = `set -Eeuo pipefail
export MC_CONFIG_DIR=/tmp/mc MC_NO_COLOR=1
mkdir -p "$MC_CONFIG_DIR/certs/CAs" && cp /run/prometheus/pki/stack-ca.pem "$MC_CONFIG_DIR/certs/CAs/"
ru="$(cat /run/prometheus/secrets/root_user)"
rp="$(cat /run/prometheus/secrets/root_password)"
printf '%s\\n%s\\n' "$ru" "$rp" | mc --quiet alias set root "$MATRIX_ENDPOINT" >/dev/null
unset rp
`;

/** The administrator's `mc` for a script of commands against alias `root` (the stack's MinIO). The script is given on standard input. @returns {{ code: number, out: string, err: string }} */
export function root({ project, minioImage, script, tag = 'r' }) {
  return proofContainer({
    project,
    name: `prometheus-probe-p8b-${tag}-root`,
    image: minioImage,
    entrypoint: '/usr/bin/bash',
    args: ['-s'],
    input: ROOT_PRELUDE + script,
  });
}

/** Everything the setup step decides, read back from the server: users, their policies, the policy documents WITH their timestamps, lifecycles WITH theirs, anonymous settings, buckets. Two equal snapshots mean nothing changed. */
export function snapshot({ project, minioImage, tag = 's' }) {
  const names = Object.values(USER_NAMES);
  const script = `
echo "== buckets"; mc --quiet ls root --json | while IFS= read -r l; do key="\${l#*\\"key\\":\\"}"; echo "\${key%%\\"*}"; done
echo "== users"; mc --quiet admin user ls root --json
${names.map((n) => `echo "== user ${n}"; mc --quiet admin user info root ${n} --json`).join('\n')}
for p in prometheus-app prometheus-curator prometheus-ops-read; do echo "== policy $p"; mc --quiet admin policy info root $p --json; done
for b in ${BUCKETS.join(' ')}; do
  echo "== anonymous $b"; mc --quiet anonymous get root/$b
  echo "== lifecycle $b"; mc --quiet ilm rule ls --json root/$b 2>&1 || true
done
`;
  const result = root({ project, minioImage, script, tag });
  if (result.code !== 0) throw new Error(`snapshot failed: ${result.err.slice(-300)}`);
  return canonicalSnapshot(result.out);
}

/**
 * The server answers with lists in an order of its own and stamps every error with a request id. Both are NOT state: the lists are sorted, the user listing is ordered by name and the ids are dropped.
 * Everything else, the CreateDate/UpdateDate of each policy and the updatedAt of each lifecycle included, stays: a rewrite of anything changes it.
 */
function canonicalSnapshot(text) {
  const sorted = (value) =>
    Array.isArray(value)
      ? value.map(sorted).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([key]) => key !== 'RequestID' && key !== 'HostID')
              .map(([key, inner]) => [key, sorted(inner)]),
          )
        : value;
  const lines = text.split('\n').map((line) => {
    if (!line.startsWith('{')) return line;
    return JSON.stringify(sorted(JSON.parse(line)));
  });
  const from = lines.indexOf('== users') + 1;
  let to = from;
  while (to < lines.length && !lines[to].startsWith('== ')) to += 1;
  return [...lines.slice(0, from), ...lines.slice(from, to).sort(), ...lines.slice(to)].join('\n');
}

/** The expiry rules as the server holds them: bucket -> days of the one enabled rule, or null when there is none (read back, not assumed). */
export function expiryRules(snapshotText) {
  const out = {};
  for (const bucket of BUCKETS) {
    const section = snapshotText.split(`== lifecycle ${bucket}\n`)[1]?.split('\n== ')[0] ?? '';
    const days = [...section.matchAll(/"Expiration":\{"Days":(\d+)\},"ID":"[^"]*","Status":"(\w+)"/g)];
    out[bucket] = section.includes('NoSuchLifecycleConfiguration')
      ? null
      : days.map((m) => `${m[1]}:${m[2]}`);
  }
  return out;
}

/** Test and proof helper: replace the application policy by hand (the dev stack's s3:*) as the administrator, or put the three users' policy back to nothing; `minio-init` must correct it. */
export function overwriteAppPolicy({ project, minioImage, document, tag = 'o' }) {
  const result = root({
    project,
    minioImage,
    tag,
    script: `cat >/tmp/p.json <<'JSON'\n${document}\nJSON\nmc --quiet admin policy create root prometheus-app /tmp/p.json\n`,
  });
  if (result.code !== 0) throw new Error(`overwriting the policy failed: ${result.err.slice(-300)}`);
}

/** Leftovers a wrongly allowed administrative attempt would leave (as the administrator): the probe user, policy and attachments. Harmless when there are none. */
export function sweepProbes({ project, minioImage, tag = 'w' }) {
  root({
    project,
    minioImage,
    tag,
    script: `
mc --quiet admin user rm root p63probe-user >/dev/null 2>&1 || echo "no p63probe-user"
mc --quiet admin policy rm root p63probe >/dev/null 2>&1 || echo "no p63probe policy"
`,
  });
}

/** Reads one object as the application user or the ops-read user (the key from its file, on standard input): `{ code, out }`; `out` is the object's bytes as text. */
export function readObject({ project, minioImage, user, bucket, key, tag = 'rd' }) {
  const file = { app: 's3_app_secret_access_key', 'ops-read': 's3_ops_read_secret_access_key' }[user];
  const variable = { app: 'S3_APP_USER', 'ops-read': 'S3_OPS_READ_USER' }[user];
  if (file === undefined) throw new Error(`unknown user ${user}`);
  return proofContainer({
    project,
    name: `prometheus-probe-p8b-${tag}-read`,
    image: minioImage,
    entrypoint: '/usr/bin/bash',
    args: ['-s'],
    input: `set -Eeuo pipefail
export MC_CONFIG_DIR=/tmp/mc MC_NO_COLOR=1
mkdir -p "$MC_CONFIG_DIR/certs/CAs" && cp /run/prometheus/pki/stack-ca.pem "$MC_CONFIG_DIR/certs/CAs/"
k="$(cat /run/prometheus/secrets/${file})"
printf '%s\\n%s\\n' "$${variable}" "$k" | mc --quiet alias set me "$MATRIX_ENDPOINT" >/dev/null
mc --quiet cat "me/${bucket}/${key}"
`,
  });
}

export const formatRows = (rows) =>
  rows
    .map(
      (row) =>
        `${row.ok ? 'PASS' : 'FAIL'}  ${String(row.user).padEnd(18)} ${String(row.bucket).padEnd(16)} ${String(row.op).padEnd(30)} expect ${row.expect.padEnd(5)} got ${row.got}`,
    )
    .join('\n');
