// T8 P6-6: the upgrade proof, from the REAL code of commit 969f870 (the stack before the curator). Not part of `pnpm test` (it builds the images and starts a stack several times, and needs a copy of 969f870).
//
//   1. a copy of 969f870 OUTSIDE this tree:   git archive 969f870 | tar -x -C <old-tree>      (never a worktree)
//      in the copy:  pnpm install --offline --frozen-lockfile --ignore-scripts
//   2. node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/upgrade-from-969f870.mjs <old-tree>
//
// Every selfhost command goes through `scratch-cli.mjs` (refuses any project but a probe project; this proof uses `prometheus-probe-p66-up`). The founder's project is never named. The new code's first `up` is
// KILLED in the middle of the upgrade, the second one finishes it from the record; the old secrets and certificates keep their hashes, the curator's volume holds copies of them, and a third `up` changes nothing.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_ROLES } from '../cli/images.js';
import { LEGACY_V1_VOLUMES } from '../cli/init-state.js';
import { LAYOUT, pathsFor, postgresImage } from '../cli/layout.js';
import { everyVolume } from '../service-table.mjs';
import { assertScratch, runScratch } from './scratch-cli.mjs';

const NEW_TREE = fileURLToPath(new URL('../../../', import.meta.url));
const OLD_TREE = resolve(process.argv[2] ?? '');
if (!existsSync(join(OLD_TREE, 'deploy/selfhost/cli/run.ts')))
  throw new Error('usage: upgrade-from-969f870.mjs <old-tree>');
const P = assertScratch('prometheus-probe-p66-up');
const PORTS = ['--https-port', '19443', '--http-port', '19080', '--mailpit-port', '19825'];
const ADDED = ['secrets_curator'];
const OLD_VOLUMES = [...LEGACY_V1_VOLUMES.rehearsal, 'secrets_minio_init', 'clamav_db', 'secrets_sandbox'];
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
  console.log(`\n## 1. a real deployment of 969f870 (project ${P}, code in ${OLD_TREE})`);
  rmSync(settingsOld, { recursive: true, force: true });
  rmSync(settingsNew, { recursive: true, force: true });
  let r = runScratch(OLD_TREE, P, ['init', ...PORTS]);
  check('old init exits 0', r.code === 0, tail(r));
  r = runScratch(OLD_TREE, P, upArgs);
  check('old up --build: every service healthy', r.code === 0, tail(r));
  const before = volumeNames();
  check(
    `it has exactly the ${String(OLD_VOLUMES.length)} volumes of P6-4/5`,
    JSON.stringify(before) === JSON.stringify([...OLD_VOLUMES].sort()),
    before.join(' '),
  );
  r = runScratch(OLD_TREE, P, ['down']);
  check('old down stops it and keeps the data', r.code === 0);
  cpSync(settingsOld, settingsNew, { recursive: true });
  const settingsBefore = readFileSync(join(settingsOld, 'stack.settings'), 'utf8');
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
    after.length === before.length + ADDED.length &&
      before.every((v) => after.includes(v)) &&
      ADDED.every((v) => after.includes(v)),
  );
  const done = record();
  check(
    'the record is complete',
    done.status === 'complete',
    JSON.stringify({ status: done.status, settingsVersion: done.settingsVersion }),
  );
  // `up` pins the images into the settings file, so only those lines may differ
  const valuesOf = (text) =>
    new Map(
      text
        .split(/\r?\n/)
        .filter((line) => line !== '' && !line.startsWith('#'))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
  const was = valuesOf(settingsBefore);
  const now = valuesOf(readFileSync(settingsFile(), 'utf8'));
  const changed = [...was].filter(([k, v]) => !/^PROMETHEUS_.*_IMAGE$/.test(k) && now.get(k) !== v);
  const added = [...now.keys()].filter((k) => !was.has(k)).sort();
  check(
    "the operator's settings are unchanged; the only new names are the two curator image pins",
    changed.length === 0 && added.join() === 'PROMETHEUS_CURATOR_NET_IMAGE,PROMETHEUS_WIKI_CURATOR_IMAGE',
    `changed: ${changed.map(([k]) => k).join() || 'none'}; added: ${added.join()}`,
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
  const curator = fingerprint(['secrets_curator']);
  const digestOf = (map, path) => map.get(path)?.split(' ').at(-1);
  const copies = {
    wiki_writer_db_password: 'secrets_migrate/wiki_writer_db_password',
    valkey_password: 'secrets_core/valkey_password',
    s3_curator_secret_access_key: 'secrets_minio_init/s3_curator_secret_access_key',
  };
  check(
    "the curator's volume holds exactly these three files, each the SAME bytes as the one already in use, owned by its uid, 0400",
    curator.size === 3 &&
      Object.entries(copies).every(
        ([name, source]) =>
          digestOf(curator, `secrets_curator/${name}`) !== undefined &&
          digestOf(curator, `secrets_curator/${name}`) === digestOf(later, source) &&
          curator.get(`secrets_curator/${name}`).startsWith('400 10012:10012 '),
      ),
    [...curator].map(([path, v]) => `${path} ${v.split(' ').slice(0, 2).join(' ')}`).join(' ; '),
  );
  const health = (service) =>
    sh(['inspect', '-f', '{{.State.Health.Status}} {{.State.StartedAt}}', `${P}-${service}-1`]).stdout.trim();
  check(
    'curator-net and curator are healthy',
    health('curator-net').startsWith('healthy') && health('curator').startsWith('healthy'),
    `${health('curator-net')} / ${health('curator')}`,
  );
  check(
    'the curator proved its egress isolation before serving',
    // the curator's events go to stderr
    /EGRESS_ISOLATION_PROVEN[\s\S]*CURATOR_SERVING/.test(sh(['logs', `${P}-curator-1`]).stderr),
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
  for (const role of IMAGE_ROLES)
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
