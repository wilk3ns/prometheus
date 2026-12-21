// T8 P6-3: the object store's setup step and its users on a REAL MinIO over TLS. A probe project `prometheus-probe-p63-mi` gets the real `selfhost:init`, then ONLY `minio` and `minio-init` run (the images of the
// other services are never needed). Every Docker object is named `prometheus-probe-p63-*` and removed by exact name; the founder's project is never named.
//   pnpm test:selfhost            (needs Docker Desktop running and the probe `core` image `prometheus-probe-p63/core:p63`, see the README "T8 P6-3")
// Proofs, each with its failing control in the same test: the allow/deny matrix of the three users (control: the dev `s3:*` policy turns the deny rows red); a second run changes nothing (the whole server state, with
// its timestamps, is equal before and after); the one-day expiry is read back from the server; a hand-altered policy, a hand-attached policy, a public bucket and a stray lifecycle are corrected; the adapters'
// contract as the application user; a failing minio-init (wrong root password, unreachable MinIO, unknown policy, missing policy file) exits non-zero with a message that names the step and no secret.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLACEHOLDER_IMAGES } from '../cli/compose.js';
import { DockerCli } from '../cli/docker.js';
import { sweepStaleProbes } from './probe-sweep.js';
import { runInit } from '../cli/init.js';
import { composeHead, pinnedImage, pathsFor, postgresImage } from '../cli/layout.js';
import {
  BUCKETS,
  DEV_POLICY,
  expiryRules,
  formatRows,
  overwriteAppPolicy,
  root,
  runContract,
  runMatrix,
  snapshot,
  sweepProbes,
} from '../proof/minio-matrix.mjs';

const PROJECT = 'prometheus-probe-p63-mi';
const CORE_IMAGE = process.env['SELFHOST_TEST_CORE_IMAGE'] ?? 'prometheus-probe-p63/core:p63';
const MINIO_IMAGE = pinnedImage(/cgr\.dev\/chainguard\/minio@sha256:[0-9a-f]{64}/);
const CONFIG = new URL('../config/', import.meta.url);
const NETWORK_ENV = {
  SELFHOST_DATA_SUBNET: '172.29.161.0/24',
  SELFHOST_POSTGRES_ADDRESS: '172.29.161.2',
  SELFHOST_VALKEY_ADDRESS: '172.29.161.3',
  SELFHOST_MINIO_ADDRESS: '172.29.161.4',
};

const docker = new DockerCli();
const sh = (args: string[], input?: string) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    ...(input === undefined ? {} : { input }),
  });
  return { code: result.status ?? 1, out: result.stdout ?? '', err: result.stderr ?? '' };
};
const imagePresent = sh(['image', 'inspect', CORE_IMAGE]).code === 0;

const work = mkdtempSync(join(tmpdir(), 'selfhost-minio-docker-'));
const paths = pathsFor(PROJECT, work);
const compose = (args: string[]) =>
  spawnSync('docker', [...composeHead(PROJECT, 'rehearsal', paths.settings), ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1', ...PLACEHOLDER_IMAGES, ...NETWORK_ENV },
  });

/** The real minio-init, as compose runs it (the real definition, mounts and user), once; the log is what a founder would see. */
function runInitStep(name: string): { code: number; log: string } {
  sh(['rm', '-f', name]);
  const result = spawnSync(
    'docker',
    [...composeHead(PROJECT, 'rehearsal', paths.settings), 'run', '--name', name, '--no-deps', 'minio-init'],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, MSYS_NO_PATHCONV: '1', ...PLACEHOLDER_IMAGES, ...NETWORK_ENV },
    },
  );
  return { code: result.status ?? 1, log: `${result.stdout}\n${result.stderr}` };
}

/** A file of `secrets_minio_init` (read as the administrator of the volume; the value stays in this process and is only ever compared). */
const secretFile = (name: string): string =>
  sh([
    'run',
    '--rm',
    '--name',
    'prometheus-probe-p63-mi-read',
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'DAC_READ_SEARCH',
    '--user',
    '0:0',
    '--entrypoint',
    'cat',
    '-v',
    `${PROJECT}_secrets_minio_init:/s:ro`,
    postgresImage(),
    `/s/${name}`,
  ]).out;

/** minio-init's own script on the project's volumes, with another network, script or policy directory (the failure modes); the real image, user and mounts. */
function scriptRun(options: { network: string; directory: string; name: string }): {
  code: number;
  log: string;
} {
  sh(['rm', '-f', options.name]);
  const result = sh([
    'run',
    '--rm',
    '--name',
    options.name,
    '--network',
    options.network,
    '--user',
    '65532:65532',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--tmpfs',
    '/tmp:rw,size=16m,mode=1777',
    '-e',
    'S3_APP_USER=prometheus-app',
    '-e',
    'S3_CURATOR_USER=prometheus-curator',
    '-e',
    'S3_OPS_READ_USER=prometheus-ops-read',
    '-v',
    `${PROJECT}_secrets_minio_init:/run/prometheus/secrets:ro`,
    '-v',
    `${PROJECT}_pki_public:/run/prometheus/pki:ro`,
    '-v',
    `${options.directory}:/etc/minio-init:ro`,
    '--entrypoint',
    '/usr/bin/bash',
    MINIO_IMAGE,
    '/etc/minio-init/minio-init.sh',
  ]);
  return { code: result.code, log: `${result.out}\n${result.err}` };
}
const configCopy = (name: string): string => {
  const directory = join(work, name);
  cpSync(new URL('.', CONFIG), directory, { recursive: true });
  return directory;
};

// a killed earlier run leaves its volumes: sweep them (exact prefix) before this run makes its own
beforeAll(() => sweepStaleProbes('prometheus-probe-p63-mi-'));

beforeAll(async () => {
  if (!imagePresent) return;
  await runInit(
    { docker, project: PROJECT, paths, say: () => undefined },
    { httpsPort: 18543, httpPort: 18580, mailpitPort: 18826 },
  );
  const up = compose(['up', '-d', '--wait', '--wait-timeout', '120', '--no-deps', 'minio']);
  if (up.status !== 0) throw new Error(`minio did not start: ${up.stderr}`);
}, 600_000);

afterAll(async () => {
  compose(['down', '--remove-orphans']);
  for (const name of sh(['ps', '-a', '--format', '{{.Names}}']).out.split('\n'))
    if (name.startsWith(`${PROJECT}-`) || name.startsWith('prometheus-probe-p63-mi-')) sh(['rm', '-f', name]);
  // by exact name: every volume of THIS probe project (the table's, plus anything a failed run left)
  for (const name of sh(['volume', 'ls', '--format', '{{.Name}}']).out.split('\n'))
    if (name.startsWith(`${PROJECT}_`)) sh(['volume', 'rm', name]);
  for (const network of sh(['network', 'ls', '--format', '{{.Name}}']).out.split('\n'))
    if (network.startsWith(`${PROJECT}_`)) sh(['network', 'rm', network]);
  rmSync(work, { recursive: true, force: true });
});

const describeIf = imagePresent ? describe : describe.skip;
const base = { project: PROJECT, coreImage: CORE_IMAGE, minioImage: MINIO_IMAGE };
const red = (rows: { user: string; bucket: string; op: string; ok: boolean }[]): string[] =>
  rows.filter((row) => !row.ok).map((row) => `${row.user}|${row.bucket}|${row.op}`);

describeIf('[T8-P6-3][ADR-S-T8-06] minio-init and the three users on a real MinIO over TLS', () => {
  let first = { code: 1, log: '' };
  let afterFirst = '';

  it('the first run makes the buckets, the users and the policies, exits 0 and prints no secret', () => {
    first = runInitStep('prometheus-probe-p63-mi-init1');
    expect(first.code, first.log).toBe(0);
    for (const bucket of BUCKETS) expect(first.log).toContain(`bucket ${bucket} created`);
    expect(first.log).toContain('policy prometheus-app written');
    expect(first.log).toMatch(/done: \d+ change\(s\) made/);
    const secrets = [
      'root_user',
      'root_password',
      's3_app_secret_access_key',
      's3_curator_secret_access_key',
      's3_ops_read_secret_access_key',
    ].map(secretFile);
    for (const value of secrets) {
      expect(value.length).toBeGreaterThanOrEqual(8);
      expect(first.log).not.toContain(value);
    }
    // `docker inspect` of the finished container: no secret in its environment, entrypoint, command or labels
    const inspected = sh(['inspect', 'prometheus-probe-p63-mi-init1']).out;
    expect(inspected).toContain('/etc/minio-init/minio-init.sh');
    for (const value of secrets) expect(inspected).not.toContain(value);
    sh(['rm', '-f', 'prometheus-probe-p63-mi-init1']);
    afterFirst = snapshot({ ...base, tag: 's1' });
  }, 300_000);

  it('the allow/deny matrix: every user, bucket and operation is as the ADR table says; administration, anonymous and presigned URLs included', () => {
    const matrix = runMatrix({ ...base, tag: 'a' });
    sweepProbes({ ...base });
    expect(matrix.seeded).toBe(true);
    expect(matrix.rows.length).toBeGreaterThan(200);
    expect(red(matrix.rows), formatRows(matrix.failed)).toEqual([]);
    // the cells the ADR allows really answer (a matrix that is all "deny" would also have no red row)
    const allowed = matrix.rows.filter((row) => row.expect === 'allow');
    expect(allowed.length).toBeGreaterThan(30);
    expect(allowed.every((row) => row.got === 'allow')).toBe(true);
    const cell = (user: string, bucket: string, op: string) =>
      matrix.rows.find((row) => row.user === user && row.bucket === bucket && row.op === op);
    expect(cell('app', 'clean-vault', 'DELETE')?.got).toBe('allow');
    expect(cell('app', 'wiki-snapshots', 'GET')?.got).toBe('deny');
    expect(cell('curator', 'wiki-snapshots', 'PUT')?.got).toBe('allow');
    expect(cell('curator', 'wiki-snapshots', 'DELETE')?.got).toBe('deny');
    expect(cell('curator', 'quarantine', 'GET')?.got).toBe('deny');
    expect(cell('ops-read', 'clean-vault', 'GET')?.got).toBe('allow');
    expect(cell('ops-read', 'clean-vault', 'PUT')?.got).toBe('deny');
    expect(cell('ops-read', 'clean-vault', 'LIST')?.got).toBe('deny');
    expect(cell('ops-read', 'quarantine', 'GET')?.got).toBe('deny');
    expect(cell('anonymous', 'quarantine', 'GET')?.got).toBe('deny');
    expect(cell('ops-read:presigned', 'exports', 'GET')?.got).toBe('deny');
    expect(cell('app:presigned', 'exports', 'PUT')?.got).toBe('allow');
    expect(cell('app', '-', 'IAM:attach-admin-to-self')?.got).toBe('deny');
    expect(cell('app:presigned', 'quarantine', 'GET_EXPIRED')?.got).toBe('deny');
    expect(cell('app:presigned', 'exports', 'GET_SWAPPED')?.got).toBe('deny');
  }, 600_000);

  it('the s3-vault adapters of the core image pass their contract against this MinIO as the application user', () => {
    const contract = runContract({ ...base });
    expect(contract.failed, contract.output).toEqual([]);
    expect(
      contract.lines.filter((line) => line.startsWith('CONTRACT ') && line.endsWith(' PASS')).length,
    ).toBeGreaterThanOrEqual(9);
    expect(contract.code).toBe(0);
  }, 600_000);

  it('the expiry rules are read back from the server: one day on quarantine and exports, nothing on the vault and the snapshots', () => {
    const rules = expiryRules(snapshot({ ...base, tag: 's2' }));
    expect(rules).toEqual({
      quarantine: ['1:Enabled'],
      'clean-vault': null,
      exports: ['1:Enabled'],
      'wiki-snapshots': null,
    });
    // control: the reader sees a different rule when there is one (an 8-day expiry written by hand)
    expect(
      expiryRules(
        '== lifecycle quarantine\n{"Rules":[{"Expiration":{"Days":8},"ID":"x","Status":"Enabled"}]}\n== lifecycle clean-vault\nNoSuchLifecycleConfiguration',
      )['quarantine'],
    ).toEqual(['8:Enabled']);
  });

  it('a second run changes nothing: it says so, and the server state, timestamps included, is equal before and after', () => {
    const second = runInitStep('prometheus-probe-p63-mi-init2');
    expect(second.code, second.log).toBe(0);
    expect(second.log).toContain('done: nothing changed');
    expect(second.log).not.toContain('changed:');
    sh(['rm', '-f', 'prometheus-probe-p63-mi-init2']);
    expect(snapshot({ ...base, tag: 's3' })).toBe(afterFirst);
  }, 300_000);

  it('control: the dev stack policy (s3:*) on the application user turns the deny rows red, and minio-init puts it right again', () => {
    overwriteAppPolicy({ ...base, document: DEV_POLICY });
    const wrong = runMatrix({ ...base, tag: 'd' });
    sweepProbes({ ...base });
    const redRows = red(wrong.rows);
    expect(redRows).toEqual(
      expect.arrayContaining([
        'app|wiki-snapshots|GET',
        'app|wiki-snapshots|PUT',
        'app|wiki-snapshots|DELETE',
        'app|wiki-snapshots|LIST',
        'app|quarantine|PUT_LIFECYCLE',
        'app|clean-vault|PUT_BUCKET_POLICY',
        'app|exports|DELETE_BUCKET',
        'app:presigned|wiki-snapshots|GET',
      ]),
    );
    expect(redRows.every((row) => row.startsWith('app'))).toBe(true);
    const fixed = runInitStep('prometheus-probe-p63-mi-init3');
    expect(fixed.code, fixed.log).toBe(0);
    expect(fixed.log).toContain('changed: policy prometheus-app written');
    sh(['rm', '-f', 'prometheus-probe-p63-mi-init3']);
    const again = runMatrix({ ...base, tag: 'e' });
    sweepProbes({ ...base });
    expect(red(again.rows), formatRows(again.failed)).toEqual([]);
  }, 900_000);

  it('hand edits are corrected: a policy attached by hand, a public bucket and a stray expiry on the vault', () => {
    const edit = root({
      ...base,
      tag: 'h',
      script: `
mc --quiet admin policy attach root readwrite --user "$S3_OPS_READ_USER"
mc --quiet anonymous set download root/exports
mc --quiet ilm rule add --expire-days 30 root/clean-vault
`,
    });
    expect(edit.code, edit.err).toBe(0);
    const bad = runMatrix({ ...base, tag: 'f' });
    sweepProbes({ ...base });
    expect(red(bad.rows).length).toBeGreaterThan(5);
    const fixed = runInitStep('prometheus-probe-p63-mi-init4');
    expect(fixed.code, fixed.log).toBe(0);
    expect(fixed.log).toMatch(/user prometheus-ops-read had the policy readwrite: detached/);
    expect(fixed.log).toContain('bucket exports was open to anonymous callers: now private');
    expect(fixed.log).toContain('bucket clean-vault had an expiry rule: removed');
    sh(['rm', '-f', 'prometheus-probe-p63-mi-init4']);
    expect(expiryRules(snapshot({ ...base, tag: 's4' }))['clean-vault']).toBeNull();
    const good = runMatrix({ ...base, tag: 'g' });
    sweepProbes({ ...base });
    expect(red(good.rows), formatRows(good.failed)).toEqual([]);
    const settled = runInitStep('prometheus-probe-p63-mi-init5');
    expect(settled.log).toContain('done: nothing changed');
    sh(['rm', '-f', 'prometheus-probe-p63-mi-init5']);
  }, 900_000);

  it('failures end non-zero with the step named and no secret in the message: unreachable MinIO, unknown policy, missing policy file, wrong root password', () => {
    const secrets = ['root_password', 's3_app_secret_access_key'].map(secretFile);
    const good = configCopy('good');
    const unreachable = scriptRun({ network: 'none', directory: good, name: 'prometheus-probe-p63-mi-f1' });
    expect(unreachable.code).not.toBe(0);
    expect(unreachable.log).toContain('FAILED at "connect as the administrator"');

    const unknown = configCopy('unknown');
    const script = readFileSync(join(unknown, 'minio-init.sh'), 'utf8');
    writeFileSync(
      join(unknown, 'minio-init.sh'),
      script.replace('"$app_key" prometheus-app', '"$app_key" prometheus-no-such-policy'),
    );
    const noPolicy = scriptRun({
      network: `${PROJECT}_data`,
      directory: unknown,
      name: 'prometheus-probe-p63-mi-f2',
    });
    expect(noPolicy.code).not.toBe(0);
    expect(noPolicy.log).toContain('FAILED at "user prometheus-app"');
    // the mutated script is the control: the real one passes on the same network
    const real = scriptRun({
      network: `${PROJECT}_data`,
      directory: good,
      name: 'prometheus-probe-p63-mi-f3',
    });
    expect(real.code, real.log).toBe(0);

    const missing = configCopy('missing');
    rmSync(join(missing, 'minio-policy-curator.json'));
    const noFile = scriptRun({
      network: `${PROJECT}_data`,
      directory: missing,
      name: 'prometheus-probe-p63-mi-f4',
    });
    expect(noFile.code).not.toBe(0);
    expect(noFile.log).toContain('the policy file minio-policy-curator.json is missing');

    // wrong root password: the volume file is replaced for one run and put back
    const original = secretFile('root_password');
    const write = (value: string) =>
      sh(
        [
          'run',
          '--rm',
          '-i',
          '--name',
          'prometheus-probe-p63-mi-w',
          '--network',
          'none',
          '--user',
          '0:0',
          '--entrypoint',
          'sh',
          '-v',
          `${PROJECT}_secrets_minio_init:/s`,
          postgresImage(),
          '-c',
          'cat > /s/root_password',
        ],
        value,
      );
    write('definitely-not-the-password');
    const wrong = runInitStep('prometheus-probe-p63-mi-f5');
    write(original);
    sh(['rm', '-f', 'prometheus-probe-p63-mi-f5']);
    expect(wrong.code).not.toBe(0);
    expect(wrong.log).toContain('the administrator could not sign in');
    expect(wrong.log).toContain('FAILED at "connect as the administrator"');
    for (const log of [unreachable.log, noPolicy.log, noFile.log, wrong.log])
      for (const value of [...secrets, 'definitely-not-the-password']) expect(log).not.toContain(value);
    // and it is the same stack again afterwards
    const healed = runInitStep('prometheus-probe-p63-mi-f6');
    expect(healed.code, healed.log).toBe(0);
    sh(['rm', '-f', 'prometheus-probe-p63-mi-f6']);
  }, 600_000);
});
