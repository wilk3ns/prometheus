// T8 P6-1: the upgrade proof, from the REAL code of commit f26a3ae. Not part of `pnpm test` (it builds the five images and starts a stack twice, about twenty minutes, and needs a copy of f26a3ae).
//
//   1. a copy of f26a3ae OUTSIDE this tree:   git archive f26a3ae | tar -x -C <old-tree>      (never a worktree)
//      in the copy: the allow-list of project names gets the probe prefix (one regular expression), then
//      pnpm install --offline --frozen-lockfile --ignore-scripts --filter "@prometheus/selfhost-compose..."     (inside the copy)
//   2. node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/upgrade-from-f26a3ae.mjs <old-tree>
//
// Every selfhost command goes through `scratch-cli.mjs` (refuses any project but prometheus-probe-p61...). The founder's project `prometheus-selfhost` is never named. Only Docker objects of the two scratch
// projects below are created, and every one is removed by exact name at the end. Hashes of files are compared, never printed with their content.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertScratch, runScratch } from './scratch-cli.mjs';
import { dockerPortOwner, firstOwner, probeLoopbackPort, windowsPortOwner } from '../cli/ports.js';
import { DockerCli } from '../cli/docker.js';
import { LEGACY_V1_VOLUMES } from '../cli/init-state.js';
import { LAYOUT, layoutOf, pathsFor, postgresImage } from '../cli/layout.js';
import { runInit } from '../cli/init.js';
import { runUp } from '../cli/up.js';
import { StackVolumes } from '../cli/volumes.js';
import { SERVICE_TABLE } from '../service-table.mjs';

const NEW_TREE = fileURLToPath(new URL('../../../', import.meta.url));
const OLD_TREE = resolve(process.argv[2] ?? '');
if (!existsSync(join(OLD_TREE, 'deploy/selfhost/cli/run.ts')))
  throw new Error('usage: upgrade-from-f26a3ae.mjs <old-tree>');
const P = assertScratch('prometheus-probe-p61-up');
const P2 = assertScratch('prometheus-probe-p61-upctl');
const PORTS = ['--https-port', '18443', '--http-port', '18080', '--mailpit-port', '18825'];
const docker = new DockerCli();
const PROBE_ROW = {
  service: 'probe',
  uid: 10098,
  gid: 10098,
  volumes: [
    { name: 'probe_data', kind: 'data', manifest: false, declared: true },
    { name: 'secrets_probe', kind: 'secret', manifest: true, declared: true },
  ],
  reads: [],
  networks: [],
  oneShot: false,
  rehearsalOnly: false,
};
const GROWN = layoutOf([...SERVICE_TABLE, PROBE_ROW]);
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ` | ${detail}`}`);
};
const sh = (args) =>
  spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
const hashOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

const volumeNames = (project) =>
  sh(['volume', 'ls', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Name}}'])
    .stdout.split('\n')
    .filter(Boolean)
    .sort();

/** path, mode, owner, FULL sha256 of every file of the given volumes (read-only, no network, content never printed). */
function fingerprint(project, volumes) {
  const mounts = volumes.flatMap((v) => ['-v', `${project}_${v}:/vol/${v}:ro`]);
  const r = sh([
    'run',
    '--rm',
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
    ...mounts,
    postgresImage(),
    '-c',
    'find /vol -type f | sort | while read -r f; do printf "%s %s %s %s\\n" "${f#/vol/}" "$(stat -c "%a %u:%g" "$f")" "$(sha256sum "$f" | cut -d" " -f1)" ""; done',
  ]);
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
const FILE_VOLUMES = LAYOUT.manifest;

function compareGroups(label, before, after) {
  const groups = { secrets: [0, 0], certificates: [0, 0] };
  for (const [path, value] of before) {
    const g = groupOf(path);
    if (g === 'record') continue;
    groups[g][0] += 1;
    if (after.get(path) === value) groups[g][1] += 1;
  }
  for (const [g, [total, same]] of Object.entries(groups))
    check(
      `${label}: ${g}: ${String(total)} files, hashes (content, mode, owner) equal: ${String(same)} of ${String(total)}`,
      total > 0 && total === same,
    );
}

const settingsOld = join(OLD_TREE, 'deploy/selfhost/generated', P);
const settingsNew = join(NEW_TREE, 'deploy/selfhost/generated', P);
const newPaths = pathsFor(P);
const recordBytes = (project) => {
  const r = sh([
    'run',
    '--rm',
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
    '-v',
    `${project}_init_state:/vol/init_state:ro`,
    postgresImage(),
    '-c',
    'cat /vol/init_state/init.json',
  ]);
  return r.stdout;
};
const containerIds = (project) =>
  sh([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--format',
    '{{.ID}} {{.Names}}',
  ])
    .stdout.split('\n')
    .filter(Boolean)
    .sort()
    .join('|');

function upContext(project, additive = {}) {
  const lines = [];
  return {
    lines,
    ctx: {
      docker,
      project,
      paths: pathsFor(project),
      say: (line) => {
        lines.push(line);
        console.log(`  | ${line}`);
      },
      probePort: probeLoopbackPort,
      portOwner: firstOwner(dockerPortOwner(docker), windowsPortOwner()),
      additive,
    },
  };
}
const refusedWith = async (run) => {
  try {
    await run();
  } catch (error) {
    return error?.code ?? `UNEXPECTED ${String(error?.message)}`;
  }
  return undefined;
};

const created = { projects: [P, P2] };
try {
  console.log(`\n## 1. a real deployment of f26a3ae (project ${P}, code in ${OLD_TREE})`);
  rmSync(settingsOld, { recursive: true, force: true });
  rmSync(settingsNew, { recursive: true, force: true });
  let r = runScratch(OLD_TREE, P, ['init', ...PORTS]);
  check('old init exits 0', r.code === 0, r.err.split('\n')[0]);
  const names14 = volumeNames(P);
  check(
    `the old init made ${String(names14.length)} labelled volumes`,
    names14.length === 14,
    names14.map((n) => n.slice(P.length + 1)).join(' '),
  );
  check(
    'they are exactly the 14 of f26a3ae',
    JSON.stringify(names14.map((n) => n.slice(P.length + 1)).sort()) ===
      JSON.stringify([...LEGACY_V1_VOLUMES.rehearsal].sort()),
  );
  check('init.json is format 1', JSON.parse(recordBytes(P)).format === 1);
  r = runScratch(OLD_TREE, P, ['up', '--build', '--wait-timeout', '600']);
  check(
    'old up --build starts it and every service is healthy',
    r.code === 0,
    r.out
      .split('\n')
      .filter((l) => /healthy|running|Building/.test(l))
      .slice(-2)
      .join(' / ') || r.err.split('\n')[0],
  );
  r = runScratch(OLD_TREE, P, ['down']);
  check('old down stops it and keeps the data', r.code === 0);
  cpSync(settingsOld, settingsNew, { recursive: true });

  console.log(`\n## 2. before: hashes of every old secret, certificate and settings file`);
  const before = fingerprint(P, FILE_VOLUMES);
  const settingsBefore = hashOf(newPaths.settings);
  const recordBefore = recordBytes(P);
  console.log(`  ${String(before.size)} files hashed; settings file ${settingsBefore.slice(0, 12)}...`);

  console.log(
    `\n## 3. the new code, a table that gained two volumes (probe_data, secrets_probe), images built from the old sources`,
  );
  let c = upContext(P, { layout: GROWN });
  let code = await refusedWith(() =>
    runUp(c.ctx, { build: false, acceptLowMemory: true, waitTimeoutSeconds: 600 }),
  );
  check(
    'up without --build: IMAGES_OUTDATED, before anything changes',
    code === 'IMAGES_OUTDATED',
    String(code),
  );
  check(
    'nothing changed: still 14 volumes, same record, same files, same settings',
    volumeNames(P).length === 14 &&
      recordBytes(P) === recordBefore &&
      hashOf(newPaths.settings) === settingsBefore &&
      [...fingerprint(P, FILE_VOLUMES)].every(([k, v]) => before.get(k) === v),
  );

  console.log(
    `\n## 4. a crash after each of two steps of the upgrade (up --build), each resumed by the next up`,
  );
  for (const step of ['upgrade-intent', 'secrets']) {
    c = upContext(P, {
      layout: GROWN,
      afterStep: (reached) => {
        if (reached === step) throw new Error(`simulated crash after ${step}`);
      },
    });
    code = await refusedWith(() =>
      runUp(c.ctx, { build: true, acceptLowMemory: true, waitTimeoutSeconds: 600 }),
    );
    const record = JSON.parse(recordBytes(P));
    check(
      `crash after ${step}: the record says upgrading (format 2, ${String(record.volumes.length)} recorded volumes, old manifest kept)`,
      String(code).includes('simulated crash') &&
        record.status === 'upgrading' &&
        record.format === 2 &&
        record.volumes.length === 14,
    );
    check(
      `crash after ${step}: every old secret and certificate is still equal (the record itself legitimately changed)`,
      [...fingerprint(P, FILE_VOLUMES)]
        .filter(([k]) => before.has(k) && groupOf(k) !== 'record')
        .every(([k, v]) => before.get(k) === v),
    );
  }

  console.log(`\n## 5. the resume: up --build finishes the upgrade, builds and starts`);
  c = upContext(P, { layout: GROWN });
  code = await refusedWith(() =>
    runUp(c.ctx, { build: true, acceptLowMemory: true, waitTimeoutSeconds: 600 }),
  );
  check('up --build resumes and the stack is healthy', code === undefined, String(code ?? ''));
  const names16 = volumeNames(P);
  const record = JSON.parse(recordBytes(P));
  check(
    `volumes: 14 before, ${String(names16.length)} after (probe_data and secrets_probe added)`,
    names16.length === 16 &&
      names16.some((n) => n.endsWith('_probe_data')) &&
      names16.some((n) => n.endsWith('_secrets_probe')),
  );
  check(
    'the record is format 2, complete, 16 volumes recorded',
    record.format === 2 && record.status === 'complete' && record.volumes.length === 16,
  );
  const after = fingerprint(P, FILE_VOLUMES);
  compareGroups('after the upgrade', before, after);
  // the settings keys other than the five image pins are byte-identical
  const pins = (path) =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((l) => !/^PROMETHEUS_[A-Z_]+_IMAGE=/.test(l));
  const oldSettingsLines = readFileSync(join(settingsOld, 'stack.settings'), 'utf8')
    .split('\n')
    .filter((l) => !/^PROMETHEUS_[A-Z_]+_IMAGE=/.test(l));
  check(
    'settings: every line except the five image pins is byte-identical to before',
    JSON.stringify(pins(newPaths.settings)) === JSON.stringify(oldSettingsLines),
  );

  console.log(`\n## 6. a second up changes nothing`);
  const ids = containerIds(P);
  const recordNow = recordBytes(P);
  const settingsNow = hashOf(newPaths.settings);
  const filesNow = fingerprint(P, FILE_VOLUMES);
  c = upContext(P, { layout: GROWN });
  code = await refusedWith(() =>
    runUp(c.ctx, { build: false, acceptLowMemory: true, waitTimeoutSeconds: 600 }),
  );
  check('second up (no --build) succeeds', code === undefined, String(code ?? ''));
  check(
    'no volume, no file, not the record, not the settings, no container was changed or recreated',
    volumeNames(P).length === 16 &&
      recordBytes(P) === recordNow &&
      hashOf(newPaths.settings) === settingsNow &&
      JSON.stringify([...fingerprint(P, FILE_VOLUMES)]) === JSON.stringify([...filesNow]) &&
      containerIds(P) === ids,
  );
  check(
    'and it said nothing was added',
    !c.lines.some((l) => /Upgrading|Volumes created|Secrets made/.test(l)),
  );

  console.log(
    `\n## 7. an OLDER program (f26a3ae) meets the format-2 record: it refuses, clearly, and harms nothing`,
  );
  runScratch(NEW_TREE, P, ['down']);
  const frozen = [...fingerprint(P, FILE_VOLUMES)];
  const volumesFrozen = volumeNames(P).join('|');
  for (const command of [['status'], ['init'], ['up']]) {
    r = runScratch(OLD_TREE, P, command);
    check(
      `old ${command[0]}: exit 1 and "init.json is not a format-1 init state"`,
      r.code === 1 && /format-1 init state/.test(r.err + r.out),
      (r.err + r.out).split('\n')[0],
    );
  }
  check(
    'nothing was changed by the three old commands (volumes, files, record)',
    volumeNames(P).join('|') === volumesFrozen &&
      JSON.stringify([...fingerprint(P, FILE_VOLUMES)]) === JSON.stringify(frozen) &&
      recordBytes(P) === recordNow,
  );
  r = runScratch(OLD_TREE, P, ['down']);
  check('old down still works (it never reads the record)', r.code === 0);

  console.log(`\n## 8. a recorded volume that is gone is a loss: refused, and nothing is created`);
  sh(['volume', 'rm', `${P}_caddy_data`]);
  const present = volumeNames(P).length;
  c = upContext(P, { layout: GROWN });
  code = await refusedWith(() =>
    runUp(c.ctx, { build: true, acceptLowMemory: true, waitTimeoutSeconds: 600 }),
  );
  check('up --build: INIT_STATE_INCONSISTENT naming caddy_data', code === 'INIT_STATE_INCONSISTENT');
  check('no volume was created', volumeNames(P).length === present);
  code = await refusedWith(() =>
    runInit({ docker, project: P, paths: pathsFor(P), say: () => undefined, layout: GROWN }, {}),
  );
  check('init: the same refusal', code === 'INIT_STATE_INCONSISTENT');

  console.log(
    `\n## 9. control: today's planner (f26a3ae) refuses a volume the table gained; the new one adds it (project ${P2})`,
  );
  r = runScratch(OLD_TREE, P2, ['init', ...PORTS]);
  check(
    'old init on the control project exits 0 (14 volumes, format 1)',
    r.code === 0 && volumeNames(P2).length === 14,
  );
  const layoutFile = join(OLD_TREE, 'deploy/selfhost/cli/layout.ts');
  const original = readFileSync(layoutFile, 'utf8');
  if (!original.includes("    'minio_data',\n    ...SECRET_VOLUMES,"))
    throw new Error('the old layout.ts is not the one expected');
  writeFileSync(
    layoutFile,
    original.replace(
      "    'minio_data',\n    ...SECRET_VOLUMES,",
      "    'minio_data',\n    'probe_data',\n    ...SECRET_VOLUMES,",
    ),
  );
  try {
    r = runScratch(OLD_TREE, P2, ['init']);
    check(
      "f26a3ae's planner with one more volume: INIT_STATE_INCONSISTENT (exit 5), nothing created",
      r.code === 5 && /INIT_STATE_INCONSISTENT/.test(r.err) && volumeNames(P2).length === 14,
      r.err.split('\n').slice(0, 3).join(' / '),
    );
  } finally {
    writeFileSync(layoutFile, original);
  }
  const outcome = await runInit(
    { docker, project: P2, paths: pathsFor(P2), say: () => undefined, layout: GROWN },
    {},
  );
  check(
    'the new planner on the same deployment: the two volumes are created',
    outcome.state.volumes.length === 16 && volumeNames(P2).length === 16,
  );
} catch (error) {
  console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
  results.push(false);
} finally {
  console.log('\n## cleanup (exact names)');
  for (const project of created.projects) {
    assertScratch(project);
    for (const id of sh(['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`])
      .stdout.split('\n')
      .filter(Boolean))
      sh(['rm', '-f', id]);
    for (const name of sh([
      'network',
      'ls',
      '--filter',
      `label=com.docker.compose.project=${project}`,
      '--format',
      '{{.Name}}',
    ])
      .stdout.split('\n')
      .filter(Boolean))
      if (name.startsWith(project)) sh(['network', 'rm', name]);
    const volumes = new StackVolumes(docker, project, postgresImage());
    const present = await volumes.existing();
    await volumes.remove(GROWN.every.filter((v) => present.has(v)));
    for (const role of ['core', 'ops-api', 'migrate', 'edge', 'web-ssr'])
      for (const tag of sh(['image', 'ls', `${project}/${role}`, '--format', '{{.Repository}}:{{.Tag}}'])
        .stdout.split('\n')
        .filter(Boolean))
        sh(['rmi', tag]);
    rmSync(join(NEW_TREE, 'deploy/selfhost/generated', project), { recursive: true, force: true });
    rmSync(join(OLD_TREE, 'deploy/selfhost/generated', project), { recursive: true, force: true });
  }
  const left = sh(['volume', 'ls', '--format', '{{.Name}}'])
    .stdout.split('\n')
    .filter((n) => created.projects.some((p) => n.startsWith(`${p}_`)));
  check('cleanup: no volume of the scratch projects is left', left.length === 0, left.join(','));
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${String(results.length - failed)} passed, ${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);
