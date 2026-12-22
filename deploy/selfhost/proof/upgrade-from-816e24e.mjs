// T8 P6-4: the upgrade proof, from the REAL code of commit 816e24e (the stack before the document pipeline). Not part of `pnpm test` (it builds the images and starts a stack several times, and needs a copy of 816e24e).
//
//   1. a copy of 816e24e OUTSIDE this tree:   git archive 816e24e | tar -x -C <old-tree>      (never a worktree)
//      in the copy:  pnpm install --offline --frozen-lockfile --ignore-scripts --filter "@prometheus/selfhost-compose..."
//   2. node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/upgrade-from-816e24e.mjs <old-tree>
//
// Every selfhost command goes through `scratch-cli.mjs` (refuses any project but a probe project; this proof uses `prometheus-probe-p64-up`). The founder's project is never named. The new code's first `up` is KILLED
// in the middle of the upgrade, the second one finishes it from the record; secrets and certificates keep their hashes; DOCUMENT_CHECKING is migrated exactly once and a later deliberate `disabled` stays.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGACY_V1_VOLUMES } from '../cli/init-state.js';
import { LAYOUT, pathsFor, postgresImage } from '../cli/layout.js';
import { everyVolume } from '../service-table.mjs';
import { assertScratch, runScratch } from './scratch-cli.mjs';

const NEW_TREE = fileURLToPath(new URL('../../../', import.meta.url));
const OLD_TREE = resolve(process.argv[2] ?? '');
if (!existsSync(join(OLD_TREE, 'deploy/selfhost/cli/run.ts')))
  throw new Error('usage: upgrade-from-816e24e.mjs <old-tree>');
const P = assertScratch('prometheus-probe-p64-up');
const PORTS = ['--https-port', '18443', '--http-port', '18080', '--mailpit-port', '18825'];
const ADDED = ['clamav_db', 'secrets_sandbox'];
const OLD_VOLUMES = [...LEGACY_V1_VOLUMES.rehearsal, 'secrets_minio_init'];
const OLD_MANIFEST_VOLUMES = LAYOUT.manifest.filter((volume) => OLD_VOLUMES.includes(volume));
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
const lines = (args) => sh(args).stdout.split('\n').filter(Boolean);
const hashOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const volumeNames = () =>
  lines(['volume', 'ls', '--filter', `label=com.docker.compose.project=${P}`, '--format', '{{.Name}}'])
    .map((name) => name.slice(P.length + 1))
    .sort();
const asRoot = (volumes, script) =>
  sh([
    'run',
    '--rm',
    '--name',
    `${P}-helper`,
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'DAC_READ_SEARCH',
    '--user',
    '0:0',
    '--entrypoint',
    'sh',
    ...volumes.flatMap((v) => ['-v', `${P}_${v}:/vol/${v}:ro`]),
    postgresImage(),
    '-c',
    script,
  ]);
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
const record = () => JSON.parse(recordBytes());
const containers = () =>
  lines(['ps', '-a', '--filter', `label=com.docker.compose.project=${P}`, '--format', '{{.ID}} {{.Names}}'])
    .filter((x) => !/-(minio-init|migrate)-1/.test(x))
    .sort()
    .join('|');
const settingsOld = join(OLD_TREE, 'deploy/selfhost/generated', P);
const settingsNew = join(NEW_TREE, 'deploy/selfhost/generated', P);
const settingsFile = () => pathsFor(P).settings;
const setting = (name) => new RegExp(`^${name}=(.*)$`, 'm').exec(readFileSync(settingsFile(), 'utf8'))?.[1];
const upArgs = ['up', '--build', '--wait-timeout', '900'];
const tail = (r) => (r.err || r.out).split('\n').slice(-4).join(' / ');

/** Starts the new `up --build` and kills it (its own process tree only) as soon as the first added volume exists: between the recorded intent and the finished record. */
async function killedUp() {
  const child = spawn(
    process.execPath,
    [
      '--conditions=@prometheus/source',
      '--import',
      'tsx',
      join(NEW_TREE, 'deploy/selfhost/cli/run.ts'),
      ...upArgs,
    ],
    { cwd: NEW_TREE, env: { ...process.env, SELFHOST_PROJECT: P }, stdio: 'ignore' },
  );
  const exited = new Promise((done) => child.on('exit', done));
  let killed = false;
  while (child.exitCode === null && !killed) {
    if (volumeNames().some((name) => ADDED.includes(name))) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
      else child.kill('SIGKILL');
      killed = true;
    } else await new Promise((done) => setTimeout(done, 200));
  }
  await exited;
  return killed;
}

try {
  console.log(`\n## 1. a real deployment of 816e24e (project ${P}, code in ${OLD_TREE})`);
  rmSync(settingsOld, { recursive: true, force: true });
  rmSync(settingsNew, { recursive: true, force: true });
  let r = runScratch(OLD_TREE, P, ['init', ...PORTS]);
  check('old init exits 0', r.code === 0, tail(r));
  r = runScratch(OLD_TREE, P, upArgs);
  check('old up --build: every service healthy', r.code === 0, tail(r));
  const before = volumeNames();
  check(
    `it has exactly the ${String(OLD_VOLUMES.length)} volumes of P6-3`,
    JSON.stringify(before) === JSON.stringify([...OLD_VOLUMES].sort()),
    before.join(' '),
  );
  check(
    'its settings say DOCUMENT_CHECKING=disabled (what its init wrote)',
    new RegExp('^DOCUMENT_CHECKING=disabled$', 'm').test(
      readFileSync(join(settingsOld, 'stack.settings'), 'utf8'),
    ),
  );
  r = runScratch(OLD_TREE, P, ['down']);
  check('old down stops it and keeps the data', r.code === 0);
  cpSync(settingsOld, settingsNew, { recursive: true });
  const files = fingerprint(OLD_MANIFEST_VOLUMES);
  console.log(`  ${String(files.size)} files hashed before`);

  console.log('\n## 2. the new code is killed in the middle of the upgrade');
  const killed = await killedUp();
  check('the first up --build was killed after an added volume existed', killed);
  const interrupted = record();
  check(
    'the record holds the intent (status upgrading), not a finished upgrade',
    interrupted.status === 'upgrading',
    String(interrupted.status),
  );

  console.log('\n## 3. the same command again finishes it');
  r = runScratch(NEW_TREE, P, upArgs);
  check('up --build: exit 0, every service healthy', r.code === 0, tail(r));
  const after = volumeNames();
  check(
    `volumes: ${String(before.length)} before, ${String(after.length)} after (${ADDED.join(', ')} added, nothing dropped)`,
    after.length === before.length + 2 &&
      before.every((v) => after.includes(v)) &&
      ADDED.every((v) => after.includes(v)),
  );
  const done = record();
  check(
    'the record is complete, with settings version 1',
    done.status === 'complete' && done.settingsVersion === 1,
    JSON.stringify({ status: done.status, settingsVersion: done.settingsVersion }),
  );
  check(
    'settings: DOCUMENT_CHECKING is now enabled with the sandbox address',
    setting('DOCUMENT_CHECKING') === 'enabled' && setting('SANDBOX_URL') === 'http://doc-sandbox:8080',
  );
  const later = fingerprint(OLD_MANIFEST_VOLUMES);
  for (const group of ['secrets', 'certificates']) {
    const names = [...files.keys()].filter((k) => groupOf(k) === group);
    const same = names.filter((k) => later.get(k) === files.get(k)).length;
    check(
      `old ${group}: ${String(names.length)} files, hashes (content, mode, owner) equal: ${String(same)} of ${String(names.length)}`,
      names.length > 0 && same === names.length,
    );
  }
  const jwk = asRoot(['secrets_sandbox'], 'cat /vol/secrets_sandbox/job_public_jwk').stdout;
  const privateJwk = asRoot(['secrets_core'], 'cat /vol/secrets_core/sandbox_job_signing_private_jwk').stdout;
  const derived = createPublicKey(createPrivateKey({ key: JSON.parse(privateJwk), format: 'jwk' })).export({
    format: 'jwk',
  });
  const published = JSON.parse(jwk);
  check(
    "the sandbox holds the public half of the core's job key and no private member",
    published.x === derived.x && published.y === derived.y && published.d === undefined,
  );

  console.log('\n## 4. a second up changes nothing');
  const snapshot = { record: recordBytes(), settings: hashOf(settingsFile()), ids: containers() };
  const filesNow = fingerprint(LAYOUT.manifest);
  r = runScratch(NEW_TREE, P, ['up', '--wait-timeout', '900']);
  check('a second up succeeds', r.code === 0, tail(r));
  check(
    'no volume, file, record, setting or long-running container changed',
    volumeNames().length === after.length &&
      recordBytes() === snapshot.record &&
      hashOf(settingsFile()) === snapshot.settings &&
      containers() === snapshot.ids &&
      JSON.stringify([...fingerprint(LAYOUT.manifest)]) === JSON.stringify([...filesNow]),
  );

  console.log('\n## 5. a deliberate later "disabled" stays');
  const text = readFileSync(settingsFile(), 'utf8')
    .replace(/^DOCUMENT_CHECKING=.*$/m, 'DOCUMENT_CHECKING=disabled')
    .replace(/^SANDBOX_URL=.*$/m, 'SANDBOX_URL=');
  writeFileSync(settingsFile(), text);
  r = runScratch(NEW_TREE, P, ['up', '--wait-timeout', '900']);
  check('up succeeds with document checking off', r.code === 0, tail(r));
  check(
    'it is still disabled after up, and the record still says version 1',
    setting('DOCUMENT_CHECKING') === 'disabled' &&
      setting('SANDBOX_URL') === '' &&
      record().settingsVersion === 1,
  );
} catch (error) {
  console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
  results.push(false);
} finally {
  console.log('\n## cleanup (exact names)');
  runScratch(NEW_TREE, P, ['down']);
  for (const id of lines(['ps', '-aq', '--filter', `label=com.docker.compose.project=${P}`]))
    sh(['rm', '-f', id]);
  for (const name of lines([
    'network',
    'ls',
    '--filter',
    `label=com.docker.compose.project=${P}`,
    '--format',
    '{{.Name}}',
  ]))
    if (name.startsWith(P)) sh(['network', 'rm', name]);
  // the killed `up` can leave an unnamed helper it had created but not started: it holds the volumes by name
  for (const volume of everyVolume())
    for (const id of lines(['ps', '-aq', '--filter', `volume=${P}_${volume}`])) sh(['rm', '-f', id]);
  for (const name of lines(['volume', 'ls', '--format', '{{.Name}}']))
    if (everyVolume().some((v) => name === `${P}_${v}`)) sh(['volume', 'rm', name]);
  for (const role of ['core', 'ops-api', 'migrate', 'edge', 'web-ssr', 'doc-sandbox'])
    for (const tag of lines(['image', 'ls', `${P}/${role}`, '--format', '{{.Repository}}:{{.Tag}}']))
      sh(['rmi', tag]);
  rmSync(settingsNew, { recursive: true, force: true });
  rmSync(settingsOld, { recursive: true, force: true });
  const left = lines(['volume', 'ls', '--format', '{{.Name}}']).filter((n) => n.startsWith(`${P}_`));
  check('cleanup: no volume of the scratch project is left', left.length === 0, left.join(','));
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${String(results.length - failed)} passed, ${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);
