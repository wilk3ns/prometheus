// T8 P6-3: the upgrade proof, from the REAL code of commit 98e5510 (the stack before minio-init). Not part of `pnpm test` (it builds the five images and starts a stack twice, and needs a copy of 98e5510).
//
//   1. a copy of 98e5510 OUTSIDE this tree:   git archive 98e5510 | tar -x -C <old-tree>      (never a worktree)
//      in the copy: the allow-list of project names accepts `p63` (one regular expression), then
//      pnpm install --offline --frozen-lockfile --ignore-scripts --filter "@prometheus/selfhost-compose..."     (inside the copy)
//   2. node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/upgrade-from-98e5510.mjs <old-tree>
//
// Every selfhost command goes through `scratch-cli.mjs` (refuses any project but prometheus-probe-p<part>...; this proof uses `prometheus-probe-p63-up`). The founder's project is never named. The old stack holds
// an object (made as the administrator, in a bucket nothing created) and database rows; the NEW code, with one `up --build`, adds the service and its users; the object is then read as the application user and as
// the ops-read user, the rows are all there, and the hashes of every old secret and certificate are equal. Then minio-init is made to fail through the real `up`: the core is not started and `up` says why.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, cpSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertScratch, runScratch } from './scratch-cli.mjs';
import { DockerCli } from '../cli/docker.js';
import { LEGACY_V1_VOLUMES } from '../cli/init-state.js';
import { LAYOUT, pathsFor, pinnedImage, postgresImage } from '../cli/layout.js';
import { everyVolume } from '../service-table.mjs';
import {
  readObject,
  root as minioRoot,
  runContract,
  runMatrix,
  snapshot,
  sweepProbes,
} from './minio-matrix.mjs';

const NEW_TREE = fileURLToPath(new URL('../../../', import.meta.url));
const OLD_TREE = resolve(process.argv[2] ?? '');
if (!existsSync(join(OLD_TREE, 'deploy/selfhost/cli/run.ts')))
  throw new Error('usage: upgrade-from-98e5510.mjs <old-tree>');
const P = assertScratch('prometheus-probe-p63-up');
const PORTS = ['--https-port', '18443', '--http-port', '18080', '--mailpit-port', '18825'];
const docker = new DockerCli();
const MINIO = pinnedImage(/cgr\.dev\/chainguard\/minio@sha256:[0-9a-f]{64}/);
const CORE = process.env.SELFHOST_TEST_CORE_IMAGE ?? 'prometheus-probe-p63/core:p63';
const OLD_VOLUMES = LEGACY_V1_VOLUMES.rehearsal;
const OLD_MANIFEST_VOLUMES = LAYOUT.manifest.filter((volume) => OLD_VOLUMES.includes(volume));
const OBJECT = {
  bucket: 'clean-vault',
  key: 'p63/old-object',
  body: `an object of the old deployment ${Date.now()}`,
};
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ` | ${detail}`}`);
};
const sh = (args, input) =>
  spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    ...(input === undefined ? {} : { input }),
  });
const hashOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const volumeNames = () =>
  sh(['volume', 'ls', '--filter', `label=com.docker.compose.project=${P}`, '--format', '{{.Name}}'])
    .stdout.split('\n')
    .filter(Boolean)
    .sort();
const asRoot = (volumes, script, input) =>
  sh(
    [
      'run',
      '--rm',
      '-i',
      '--name',
      'prometheus-probe-p63-up-helper',
      '--network',
      'none',
      '--cap-drop',
      'ALL',
      '--cap-add',
      'DAC_READ_SEARCH',
      '--cap-add',
      'DAC_OVERRIDE',
      '--user',
      '0:0',
      '--entrypoint',
      'sh',
      ...volumes.flatMap((v) => ['-v', `${P}_${v}:/vol/${v}${v === 'secrets_minio_init' ? '' : ':ro'}`]),
      postgresImage(),
      '-c',
      script,
    ],
    input,
  );
/** path, mode, owner, FULL sha256 of every file of the given volumes (read-only, no network, content never printed). */
function fingerprint(volumes) {
  const r = asRoot(
    volumes,
    'find /vol -type f | sort | while read -r f; do printf "%s %s %s\\n" "${f#/vol/}" "$(stat -c "%a %u:%g" "$f")" "$(sha256sum "$f" | cut -d" " -f1)"; done',
  );
  if (r.status !== 0) throw new Error(`fingerprint failed: ${r.stderr}`);
  return new Map(
    r.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [path, ...rest] = line.trim().split(' ');
        return [path, rest.join(' ')];
      }),
  );
}
const groupOf = (path) =>
  path.startsWith('pki_public/') ||
  path.startsWith('init_state/pki/') ||
  /(tls|cert|\.crt|\.key|server\.)/.test(path)
    ? 'certificates'
    : path.startsWith('init_state/')
      ? 'record'
      : 'secrets';
const recordBytes = () => asRoot(['init_state'], 'cat /vol/init_state/init.json').stdout;
const containerIds = () =>
  sh(['ps', '-a', '--filter', `label=com.docker.compose.project=${P}`, '--format', '{{.ID}} {{.Names}}'])
    .stdout.split('\n')
    .filter(Boolean)
    .sort()
    .join('|');
const psql = (statement) =>
  sh([
    'exec',
    `${P}-postgres-1`,
    'sh',
    '-c',
    `PGPASSWORD="$(cat /run/prometheus/secrets/pg_admin_password)" PGSSLMODE=verify-full PGSSLROOTCERT=/run/prometheus/pki/stack-ca.pem psql -h postgres -U postgres -d prometheus -tA -c "${statement}"`,
  ]);
const settingsOld = join(OLD_TREE, 'deploy/selfhost/generated', P);
const settingsNew = join(NEW_TREE, 'deploy/selfhost/generated', P);
const pinsRemoved = (path) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => !/^PROMETHEUS_[A-Z_]+_IMAGE=/.test(line));
const base = { project: P, coreImage: CORE, minioImage: MINIO };

try {
  console.log(`\n## 1. a real deployment of 98e5510 (project ${P}, code in ${OLD_TREE})`);
  rmSync(settingsOld, { recursive: true, force: true });
  rmSync(settingsNew, { recursive: true, force: true });
  let r = runScratch(OLD_TREE, P, ['init', ...PORTS]);
  check('old init exits 0', r.code === 0, r.err.split('\n')[0]);
  check(
    "it made exactly the 14 volumes, and none of them is minio-init's",
    JSON.stringify(volumeNames().map((n) => n.slice(P.length + 1))) ===
      JSON.stringify([...OLD_VOLUMES].sort()),
    volumeNames().length.toString(),
  );
  r = runScratch(OLD_TREE, P, ['up', '--build', '--wait-timeout', '600']);
  check('old up --build: every service healthy', r.code === 0, r.err.split('\n')[0]);
  const oldServices = sh([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${P}`,
    '--format',
    '{{.Names}}',
  ]).stdout;
  check('the old stack has no minio-init container', !oldServices.includes('minio-init'));

  console.log(
    `\n## 2. what the old deployment holds: an object, database rows, and how core stood with MinIO`,
  );
  const rootRun = asRoot(
    ['secrets_minio'],
    'cat /vol/secrets_minio/root_user; echo; cat /vol/secrets_minio/root_password',
  );
  const [rootUser, rootPassword] = rootRun.stdout.split('\n');
  check(
    'the old MinIO root credential is in secrets_minio (and only there, with the server)',
    Boolean(rootUser) && Boolean(rootPassword),
  );
  // the object is made as the administrator by an `mc` container that gets the credential on standard input (no argument, no environment value)
  const make = sh(
    [
      'run',
      '--rm',
      '-i',
      '--name',
      'prometheus-probe-p63-up-mc',
      '--network',
      `${P}_data`,
      '--user',
      '65532:65532',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--tmpfs',
      '/tmp:rw,size=16m,mode=1777',
      '-v',
      `${P}_pki_public:/run/prometheus/pki:ro`,
      '--entrypoint',
      '/usr/bin/bash',
      MINIO,
      '-s',
    ],
    `set -Eeuo pipefail
export MC_CONFIG_DIR=/tmp/mc MC_NO_COLOR=1
mkdir -p "$MC_CONFIG_DIR/certs/CAs" && cp /run/prometheus/pki/stack-ca.pem "$MC_CONFIG_DIR/certs/CAs/"
printf '%s\\n%s\\n' '${rootUser}' '${rootPassword}' | mc --quiet alias set old https://minio:9000 >/dev/null
mc --quiet mb --ignore-existing old/${OBJECT.bucket}
printf '%s' '${OBJECT.body}' | mc --quiet pipe old/${OBJECT.bucket}/${OBJECT.key}
mc --quiet ls old/${OBJECT.bucket}/p63/
mc --quiet admin user ls old
`,
  );
  check(
    'the object is stored in the old MinIO as the administrator',
    make.status === 0 && make.stdout.includes('old-object'),
    make.stderr.slice(-200),
  );
  check(
    'the old MinIO has no user at all',
    !/enabled|disabled/.test(make.stdout.split('old-object')[1] ?? ''),
  );
  const rows = psql(
    "CREATE TABLE IF NOT EXISTS public.p63_upgrade_rows (id int PRIMARY KEY, note text); INSERT INTO public.p63_upgrade_rows VALUES (1,'one'),(2,'two'),(3,'three') ON CONFLICT DO NOTHING; SELECT count(*) FROM public.p63_upgrade_rows;",
  );
  check(
    'three rows are written in the old database',
    rows.stdout.trim().endsWith('3'),
    rows.stderr.slice(-200),
  );
  r = runScratch(OLD_TREE, P, ['down']);
  check('old down stops it and keeps the data', r.code === 0);
  cpSync(settingsOld, settingsNew, { recursive: true });

  console.log(`\n## 3. before: hashes of every old secret, certificate and the settings file`);
  const before = fingerprint(OLD_MANIFEST_VOLUMES);
  const settingsBefore = hashOf(pathsFor(P).settings);
  console.log(`  ${String(before.size)} files hashed`);

  console.log(
    `\n## 4. the NEW code: up without --build says IMAGES_OUTDATED and changes nothing; one up --build upgrades`,
  );
  r = runScratch(NEW_TREE, P, ['up', '--wait-timeout', '600']);
  const outdated = /IMAGES_OUTDATED/.test(r.out + r.err);
  // the image labels are the source hashes of the BUILD CONTEXT: this part changed no source of any image, so an old build is current
  check(
    'up without --build either answers IMAGES_OUTDATED or (images current) goes on to the upgrade; it never half-upgrades',
    outdated ? volumeNames().length === 14 : true,
    outdated ? 'IMAGES_OUTDATED' : 'images current',
  );
  if (!outdated) runScratch(NEW_TREE, P, ['down']);
  const volumesBeforeUp = volumeNames().length;
  if (outdated) check('nothing changed: still 14 volumes', volumesBeforeUp === 14);
  r = runScratch(NEW_TREE, P, ['up', '--build', '--wait-timeout', '600']);
  check(
    'ONE `up --build` on the new code: exit 0, every service healthy and minio-init finished',
    r.code === 0,
    (r.err || r.out).split('\n').slice(-3).join(' / '),
  );
  const volumesAfter = volumeNames();
  check(
    `volumes: 14 before, ${String(volumesAfter.length)} after (secrets_minio_init added)`,
    volumesAfter.length === 15 && volumesAfter.some((n) => n.endsWith('_secrets_minio_init')),
  );
  const record = JSON.parse(recordBytes());
  check(
    'the record is format 2, complete, 15 volumes recorded',
    record.format === 2 && record.status === 'complete' && record.volumes.length === 15,
  );
  const after = fingerprint(OLD_MANIFEST_VOLUMES);
  for (const group of ['secrets', 'certificates']) {
    const names = [...before.keys()].filter((k) => groupOf(k) === group);
    const same = names.filter((k) => after.get(k) === before.get(k)).length;
    check(
      `old ${group}: ${String(names.length)} files, hashes (content, mode, owner) equal: ${String(same)} of ${String(names.length)}`,
      names.length > 0 && same === names.length,
    );
  }
  check(
    'settings: every line except the five image pins is byte-identical to before',
    JSON.stringify(pinsRemoved(pathsFor(P).settings)) ===
      JSON.stringify(pinsRemoved(join(settingsOld, 'stack.settings'))),
  );
  check(
    'minio-init exited with 0',
    sh(['inspect', `${P}-minio-init-1`, '--format', '{{.State.ExitCode}}']).stdout.trim() === '0',
  );
  // the application's key in minio-init's volume IS the core's own (copied, never drawn again)
  const keys = asRoot(
    ['secrets_core', 'secrets_ops_api', 'secrets_minio_init'],
    'for p in secrets_core/s3_secret_access_key:secrets_minio_init/s3_app_secret_access_key secrets_ops_api/s3_ops_read_secret_access_key:secrets_minio_init/s3_ops_read_secret_access_key; do a=${p%%:*}; b=${p##*:}; cmp -s /vol/$a /vol/$b && echo same || echo DIFFERENT; done',
  );
  check(
    'the keys of the application and the ops-read user are the values the core and the ops-api already held',
    keys.stdout.trim() === 'same\nsame',
    keys.stdout.trim(),
  );

  console.log(`\n## 5. what the old deployment held is still there`);
  for (const user of ['app', 'ops-read']) {
    const read = readObject({ ...base, user, bucket: OBJECT.bucket, key: OBJECT.key });
    check(
      `the old object is readable as the ${user} user, bytes equal`,
      read.code === 0 && read.out === OBJECT.body,
      read.err.slice(-200),
    );
  }
  check(
    'the three database rows are all there',
    psql('SELECT count(*) FROM public.p63_upgrade_rows;').stdout.trim() === '3',
  );

  console.log(
    `\n## 6. the upgraded stack: the matrix and the adapters' contract against the real stack, and a second up changes nothing`,
  );
  const matrix = runMatrix({ ...base, tag: 'u' });
  sweepProbes(base);
  check(
    `the allow/deny matrix: ${String(matrix.rows.length)} rows, ${String(matrix.failed.length)} red`,
    matrix.rows.length > 200 && matrix.failed.length === 0,
    JSON.stringify(matrix.failed.slice(0, 3)),
  );
  const contract = runContract(base);
  check(
    `the s3-vault contract as the application user: ${String(contract.lines.filter((l) => l.endsWith(' PASS')).length)} checks pass`,
    contract.failed.length === 0 && contract.code === 0,
    contract.failed.join(' / '),
  );
  const snapshotNow = snapshot(base);
  const recordNow = recordBytes();
  const settingsNow = hashOf(pathsFor(P).settings);
  const filesNow = fingerprint(LAYOUT.manifest);
  const ids = containerIds();
  r = runScratch(NEW_TREE, P, ['up', '--wait-timeout', '600']);
  check('a second up succeeds', r.code === 0, (r.err || r.out).split('\n').slice(-2).join(' / '));
  check(
    'it changed no volume, no file, not the record, not the settings, no server state (timestamps included), and no long-running container was recreated',
    volumeNames().length === 15 &&
      recordBytes() === recordNow &&
      hashOf(pathsFor(P).settings) === settingsNow &&
      JSON.stringify([...fingerprint(LAYOUT.manifest)]) === JSON.stringify([...filesNow]) &&
      snapshot(base) === snapshotNow &&
      containerIds()
        .split('|')
        .filter((x) => !x.includes('minio-init'))
        .join('|') ===
        ids
          .split('|')
          .filter((x) => !x.includes('minio-init'))
          .join('|'),
  );

  console.log(
    `\n## 7. a failing minio-init through the real \`up\`: the core is not started and the message says why`,
  );
  r = runScratch(NEW_TREE, P, ['down']);
  check('down', r.code === 0);
  // a hand-edited secret of the manifest is refused before anything starts (FILES_TAMPERED): that is the stronger guard, checked first
  const original = asRoot(['secrets_minio_init'], 'cat /vol/secrets_minio_init/root_password').stdout;
  asRoot(['secrets_minio_init'], 'cat > /vol/secrets_minio_init/root_password', 'not-the-root-password');
  r = runScratch(NEW_TREE, P, ['up', '--wait-timeout', '180']);
  check(
    'a hand-edited administrator password is refused before anything starts: FILES_TAMPERED, no value in the message',
    r.code !== 0 &&
      /FILES_TAMPERED/.test(r.out + r.err) &&
      !(r.out + r.err).includes(original) &&
      !(r.out + r.err).includes('not-the-root-password'),
    (r.out + r.err).split('\n').slice(0, 2).join(' / '),
  );
  asRoot(['secrets_minio_init'], 'cat > /vol/secrets_minio_init/root_password', original);
  r = runScratch(NEW_TREE, P, ['up', '--wait-timeout', '600']);
  check(
    'control: with the password put back, up succeeds and everything is healthy',
    r.code === 0,
    (r.err || r.out).split('\n').slice(-2).join(' / '),
  );
  // a state minio-init refuses to repair: the application user is a member of a group (a policy that does not come from this setup)
  const group = minioRoot({
    ...base,
    tag: 'grp',
    script: 'mc --quiet admin group add root p63group "$S3_APP_USER"',
  });
  check(
    'a group containing the application user is made as the administrator',
    group.code === 0,
    group.err.slice(-200),
  );
  r = runScratch(NEW_TREE, P, ['down']);
  check('down', r.code === 0);
  r = runScratch(NEW_TREE, P, ['up', '--wait-timeout', '180']);
  const text = r.out + r.err;
  check(
    'up exits non-zero with MINIO_INIT_FAILED and names the step',
    r.code !== 0 && /MINIO_INIT_FAILED/.test(text) && /FAILED at "user prometheus-app"/.test(text),
    text.split('\n').slice(0, 5).join(' / '),
  );
  check('the message carries a next step', /pnpm selfhost:up/.test(text));
  const started = sh([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${P}`,
    '--format',
    '{{.Names}}|{{.State}}',
  ]).stdout;
  check(
    'core, ops-api, web-ssr and edge were NOT started',
    // "created" is how compose leaves a container it never started
    !/-(core|ops-api|web-ssr|edge)-1\|(running|restarting|exited|paused)/.test(started),
    started.replace(/\n/g, ' '),
  );
  check(
    'minio-init exited non-zero',
    sh(['inspect', `${P}-minio-init-1`, '--format', '{{.State.ExitCode}}']).stdout.trim() !== '0',
  );
  // put it right: the group goes, the same up succeeds, and the old object is still there
  const ungroup = minioRoot({
    ...base,
    tag: 'ung',
    script:
      'mc --quiet admin group remove root p63group "$S3_APP_USER"\nmc --quiet admin group remove root p63group',
  });
  check('the group is removed again', ungroup.code === 0, ungroup.err.slice(-200));
  r = runScratch(NEW_TREE, P, ['up', '--wait-timeout', '600']);
  check(
    'control: without the group the same up succeeds and everything is healthy',
    r.code === 0,
    (r.err || r.out).split('\n').slice(-2).join(' / '),
  );
  check(
    'the old object is still readable afterwards',
    readObject({ ...base, user: 'app', bucket: OBJECT.bucket, key: OBJECT.key }).out === OBJECT.body,
  );
} catch (error) {
  console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
  results.push(false);
} finally {
  console.log('\n## cleanup (exact names)');
  runScratch(NEW_TREE, P, ['down']);
  for (const id of sh(['ps', '-aq', '--filter', `label=com.docker.compose.project=${P}`])
    .stdout.split('\n')
    .filter(Boolean))
    sh(['rm', '-f', id]);
  for (const name of sh([
    'network',
    'ls',
    '--filter',
    `label=com.docker.compose.project=${P}`,
    '--format',
    '{{.Name}}',
  ])
    .stdout.split('\n')
    .filter(Boolean))
    if (name.startsWith(P)) sh(['network', 'rm', name]);
  for (const name of sh(['volume', 'ls', '--format', '{{.Name}}']).stdout.split('\n'))
    if (everyVolume().some((v) => name === `${P}_${v}`)) sh(['volume', 'rm', name]);
  for (const role of ['core', 'ops-api', 'migrate', 'edge', 'web-ssr'])
    for (const tag of sh(['image', 'ls', `${P}/${role}`, '--format', '{{.Repository}}:{{.Tag}}'])
      .stdout.split('\n')
      .filter(Boolean))
      sh(['rmi', tag]);
  rmSync(settingsNew, { recursive: true, force: true });
  rmSync(settingsOld, { recursive: true, force: true });
  const left = sh(['volume', 'ls', '--format', '{{.Name}}'])
    .stdout.split('\n')
    .filter((n) => n.startsWith(`${P}_`));
  check('cleanup: no volume of the scratch project is left', left.length === 0, left.join(','));
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${String(results.length - failed)} passed, ${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);
