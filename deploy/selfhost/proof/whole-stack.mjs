// T8 P6-7: the whole-stack proof at full size, from the REAL code of commit f26a3ae (the 14-volume format an existing deployment has). Not part of `pnpm test`: it builds the old and the new images and starts a
// stack many times (about half an hour), and needs a copy of f26a3ae.
//
//   1. a copy of f26a3ae OUTSIDE this tree:   git archive f26a3ae | tar -x -C <old-tree>      (never a worktree)
//      in the copy: the allow-list of project names gets the probe prefix (`prometheus-probe-p5c[a-z0-9-]*` -> `prometheus-probe-p[0-9][a-z0-9-]*` in deploy/selfhost/cli/layout.ts), then
//      pnpm install --offline --frozen-lockfile --ignore-scripts
//   2. node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/whole-stack.mjs <old-tree> [live] [rehearsal]
//
// Every selfhost command goes through `scratch-cli.mjs` (refuses any project but a probe project). The founder's project is never named. It proves:
//   live       the 13-volume deployment of the old `init --no-rehearsal` (dummy non-secret values, no vendor key) is upgraded by the new `init`, the routine `up` runs: old secrets and certificates hash-equal.
//              A live `up` is NOT started here (its vendor secrets cannot be supplied yet, and an acme edge would contact a certificate authority).
//   rehearsal  a SEEDED 14-volume deployment, ONE `up --build`: database rows and stored objects equal, secrets and certificates hash-equal, 14 -> 18 volumes, settings migrated once, every service healthy,
//              `selfhost:status` clean; then a second `up` changes nothing (with its failing controls: a changed config file recreates exactly the service that mounts it, and a changed egress rule file the
//              sidecar); then a stopped sidecar leaves the curator closed and `up` brings both back; then `status` over a stopped service and a failed one-shot.
// Only files of this tree that the proof itself changes are the three it restores (in a `finally`).
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_ROLES } from '../cli/images.js';
import { LEGACY_V1_VOLUMES } from '../cli/init-state.js';
import { LAYOUT, pathsFor, postgresImage } from '../cli/layout.js';
import { composeServices, everyVolume, volumesOf } from '../service-table.mjs';
import { assertScratch, runScratch } from './scratch-cli.mjs';

const NEW_TREE = fileURLToPath(new URL('../../../', import.meta.url));
const OLD_TREE = resolve(process.argv[2] ?? '');
if (!existsSync(join(OLD_TREE, 'deploy/selfhost/cli/run.ts')))
  throw new Error('usage: whole-stack.mjs <old-tree> [live] [rehearsal]');
const WANTED = process.argv.slice(3).length > 0 ? process.argv.slice(3) : ['live', 'rehearsal'];
const P = assertScratch('prometheus-probe-p67-up');
const L = assertScratch('prometheus-probe-p67-live');
const PORTS = ['--https-port', '18443', '--http-port', '18080', '--mailpit-port', '18825'];
const MINIO_IMAGE = /cgr\.dev\/chainguard\/minio@sha256:[0-9a-f]{64}/.exec(
  readFileSync(join(NEW_TREE, 'deploy/selfhost/compose.yaml'), 'utf8'),
)[0];
const BUCKETS = ['quarantine', 'clean-vault', 'exports', 'wiki-snapshots'];
const ADDED = ['clamav_db', 'secrets_curator', 'secrets_minio_init', 'secrets_sandbox'];
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ` | ${detail}`}`);
  return ok;
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sh = (args, input) =>
  spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    ...(input === undefined ? {} : { input }),
  });
const lines = (args) => sh(args).stdout.split('\n').filter(Boolean);
const hashOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const volumeNames = (project) =>
  lines(['volume', 'ls', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Name}}'])
    .map((name) => name.slice(project.length + 1))
    .sort();
const container = (service) => `${P}-${service}-1`;
const asRoot = (project, volumes, script) =>
  sh([
    'run',
    '--rm',
    '--name',
    `${project}-helper`,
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
    ...volumes.flatMap((v) => ['-v', `${project}_${v}:/vol/${v}:ro`]),
    postgresImage(),
    '-c',
    script,
  ]);
/** path -> "mode owner sha256" of every file of the given volumes (read-only, no network, content never printed). */
function fingerprint(project, volumes) {
  const r = asRoot(
    project,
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
function compareFiles(label, before, after) {
  for (const group of ['secrets', 'certificates']) {
    const names = [...before.keys()].filter((name) => groupOf(name) === group);
    const same = names.filter((name) => after.get(name) === before.get(name)).length;
    check(
      `${label}: old ${group}: ${String(names.length)} files, content, mode and owner equal: ${String(same)} of ${String(names.length)}`,
      names.length > 0 && same === names.length,
    );
  }
}
const recordBytes = (project) => asRoot(project, ['init_state'], 'cat /vol/init_state/init.json').stdout;
const tail = (r) => (r.err || r.out).split('\n').filter(Boolean).slice(-6).join(' / ');

function removeProject(project) {
  assertScratch(project);
  for (const id of lines(['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`]))
    sh(['rm', '-f', id]);
  for (const volume of everyVolume())
    for (const id of lines(['ps', '-aq', '--filter', `volume=${project}_${volume}`])) sh(['rm', '-f', id]);
  for (const name of lines([
    'network',
    'ls',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--format',
    '{{.Name}}',
  ]))
    if (name.startsWith(project)) sh(['network', 'rm', name]);
  for (const name of lines(['volume', 'ls', '--format', '{{.Name}}']))
    if (everyVolume().some((v) => name === `${project}_${v}`)) sh(['volume', 'rm', name]);
  for (const role of IMAGE_ROLES)
    for (const tag of lines(['image', 'ls', `${project}/${role}`, '--format', '{{.Repository}}:{{.Tag}}']))
      sh(['rmi', tag]);
  rmSync(join(NEW_TREE, 'deploy/selfhost/generated', project), { recursive: true, force: true });
  rmSync(join(OLD_TREE, 'deploy/selfhost/generated', project), { recursive: true, force: true });
  const left = lines(['volume', 'ls', '--format', '{{.Name}}']).filter((n) => n.startsWith(`${project}_`));
  check(`cleanup: no volume of ${project} is left`, left.length === 0, left.join(','));
}

// ------------------------------------------------------------------------------------------ the live variant (13 volumes)
/** Non-secret values that satisfy the old loader's live rules. None is real; no vendor is ever called (nothing is started). */
const LIVE_VALUES = {
  BREAKER_UAH_PER_EUR: '45',
  TURNSTILE_HOSTNAMES: 'app.example.test',
  MAIL_PROVIDER: 'resend',
  MAIL_FROM: 'noreply@example.test',
  OPENAI_BASE_URL: 'https://eu.api.openai.com/v1',
  OPENAI_PII_ALLOWED_HOSTS: 'eu.api.openai.com',
  GEMINI_MODE: 'vertex',
  VERTEX_PROJECT: 'dummy-project',
  VERTEX_LOCATION: 'europe-west4',
  VERTEX_PII_ALLOWED_HOSTS: 'europe-west4-aiplatform.googleapis.com',
  PRICING_CATALOG: 'BETA_PRE_VAT',
  AZ_VAT_REGIME: 'PRE_STS_BETA',
  ACTIVE_SEASON: '2027-FALL',
  CAMPAIGNS_ENABLED: 'true',
  DOCUMENT_CHECKING: 'enabled',
  SANDBOX_URL: 'http://doc-sandbox:8080',
  IMPRINT_REGISTRY_CODE: '12345678',
  IMPRINT_REGISTERED_ADDRESS: 'Scratch street 1, 10111 Tallinn, Estonia',
  IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
};
function setValues(file, values) {
  const kept = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line !== '' && !(line.split('=')[0] in values));
  writeFileSync(file, `${[...kept, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join('\n')}\n`);
}

function live() {
  console.log(`\n## live variant (project ${L})`);
  const settingsOld = join(OLD_TREE, 'deploy/selfhost/generated', L);
  const init = ['init', '--no-rehearsal', '--domain', 'example.test', '--edge-mode', 'acme'];
  let r = runScratch(OLD_TREE, L, init);
  check('old live init asks for the live values first', /LIVE_SETTINGS_MISSING/.test(r.err + r.out));
  setValues(join(settingsOld, 'stack.settings'), LIVE_VALUES);
  r = runScratch(OLD_TREE, L, ['init']);
  check('old live init then finishes', r.code === 0, tail(r));
  const before = volumeNames(L);
  check(
    `it made the ${String(LEGACY_V1_VOLUMES.live.length)} volumes of the old live format`,
    JSON.stringify(before) === JSON.stringify([...LEGACY_V1_VOLUMES.live].sort()),
    `${String(before.length)}: ${before.join(' ')}`,
  );
  const oldManifest = LAYOUT.manifest.filter((v) => before.includes(v));
  const files = fingerprint(L, oldManifest);
  cpSync(settingsOld, join(NEW_TREE, 'deploy/selfhost/generated', L), { recursive: true });
  r = runScratch(NEW_TREE, L, ['init']);
  check('the new init (the additive routine of `up`) upgrades it', r.code === 0, tail(r));
  const after = volumeNames(L);
  const expected = [...volumesOf('live')].sort();
  check(
    `volumes: ${String(before.length)} -> ${String(after.length)}, exactly the live set of the table`,
    JSON.stringify(after) === JSON.stringify(expected),
    after.filter((v) => !before.includes(v)).join(' '),
  );
  compareFiles('live', files, fingerprint(L, oldManifest));
  const record = recordBytes(L);
  const settings = hashOf(pathsFor(L).settings);
  const all = fingerprint(
    L,
    LAYOUT.manifest.filter((v) => after.includes(v)),
  );
  r = runScratch(NEW_TREE, L, ['init']);
  check(
    'a second init changes nothing (record, settings, every file)',
    r.code === 0 &&
      recordBytes(L) === record &&
      hashOf(pathsFor(L).settings) === settings &&
      JSON.stringify([
        ...fingerprint(
          L,
          LAYOUT.manifest.filter((v) => after.includes(v)),
        ),
      ]) === JSON.stringify([...all]),
  );
}

// ------------------------------------------------------------------------------------------ the seeded rehearsal deployment
const psql = (statement) =>
  sh(
    [
      'exec',
      '-i',
      container('postgres'),
      'psql',
      '-U',
      'postgres',
      '-d',
      'prometheus',
      '-v',
      'ON_ERROR_STOP=1',
      '-At',
      '-f',
      '-',
    ],
    statement,
  );
/** Every row of every table outside the system schemas, as `schema.table <md5 of the row>`, sorted. */
function rows() {
  const r = psql(
    String.raw`select format('select %L || chr(32) || md5(t::text) from only %I.%I t;', n.nspname || '.' || c.relname, n.nspname, c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%' order by 1
\gexec
`,
  );
  if (r.status !== 0) throw new Error(`cannot read the rows: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean).sort();
}
const byTable = (list) => {
  const counts = new Map();
  for (const line of list) {
    const table = line.split(' ')[0];
    counts.set(table, (counts.get(table) ?? 0) + 1);
  }
  return counts;
};
/** Rows of `a` that are not in `b` (as a multiset), counted per table. */
function missingFrom(a, b) {
  const left = new Map();
  for (const line of b) left.set(line, (left.get(line) ?? 0) + 1);
  const out = [];
  for (const line of a) {
    const n = left.get(line) ?? 0;
    if (n === 0) out.push(line);
    else left.set(line, n - 1);
  }
  return byTable(out);
}
const describe = (map) => [...map].map(([table, n]) => `${table}:${String(n)}`).join(' ') || 'none';

/** `mc` as the administrator of the scratch MinIO, over TLS with the stack CA, in a throwaway container. */
function mc(script) {
  return sh([
    'run',
    '--rm',
    '--name',
    `${P}-mc`,
    '--network',
    `${P}_data`,
    '--user',
    '65532:65532',
    '--cap-drop',
    'ALL',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,mode=1777',
    '-v',
    `${P}_secrets_minio:/run/s:ro`,
    '-v',
    `${P}_pki_public:/run/pki:ro`,
    '--entrypoint',
    '/usr/bin/bash',
    MINIO_IMAGE,
    '-c',
    `set -euo pipefail
export MC_CONFIG_DIR=/tmp/mc
mkdir -p /tmp/mc/certs/CAs && cp /run/pki/stack-ca.pem /tmp/mc/certs/CAs/
mc() { command mc --config-dir /tmp/mc --quiet "$@"; }
printf '%s\\n%s\\n' "$(cat /run/s/root_user)" "$(cat /run/s/root_password)" | mc alias set root https://minio:9000 >/dev/null
${script}`,
  ]);
}
/** `bucket/key sha256` of every stored object. */
function objects() {
  const r = mc(
    `for b in $(mc ls root | while read -r line; do n=\${line##* }; echo "\${n%/}"; done); do
  mc ls --recursive root/$b | while read -r line; do k=\${line##* }; printf '%s/%s %s\\n' "$b" "$k" "$(mc cat root/$b/$k | sha256sum | { read -r h _; echo "$h"; })"; done
done`,
  );
  if (r.status !== 0) throw new Error(`cannot read the objects: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean).sort();
}

const readFromContainer = (name, path) => {
  const r = sh(['exec', name, 'cat', path]);
  if (r.status !== 0) throw new Error(`cannot read ${path}: ${r.stderr}`);
  return r.stdout;
};
function https(port, host, path, { ca, method = 'GET', body, servername } = {}) {
  return new Promise((done) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        servername: servername ?? host,
        path,
        method,
        ca,
        headers: {
          host: port === 443 ? host : `${host}:${String(port)}`,
          ...(body === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
        },
        timeout: 20_000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => done({ status: res.statusCode, body: data }));
      },
    );
    req.on('error', (error) => done({ error: error.code ?? error.message }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(body);
  });
}

/** A real student journey of the OLD stack (sign-up by mailed code), then rows and objects put in by hand: what a deployment that has been used holds. */
async function seed() {
  const edgeCa = readFromContainer(container('edge'), '/run/prometheus/pki/edge-ca.pem');
  const stackCa = readFromContainer(container('edge'), '/run/prometheus/pki/stack-ca.pem');
  const app = 'app.prometheusedu.localhost';
  const email = 'seeded-student@example.com';
  await https(18443, app, '/api/v1/auth/email/start', {
    ca: edgeCa,
    method: 'POST',
    body: JSON.stringify({ email, preferred_language: 'en', turnstile_token: 'rehearsal' }),
  });
  let code;
  for (let i = 0; i < 30 && code === undefined; i += 1) {
    await sleep(1000);
    const list = await https(18825, 'mailpit', '/api/v1/messages', { ca: stackCa, servername: 'mailpit' });
    code = JSON.parse(list.body ?? '{"messages":[]}')
      .messages.find((m) => m.To.some((t) => t.Address === email))
      ?.Subject.match(/(\d{6})/)?.[1];
  }
  const verify = await https(18443, app, '/api/v1/auth/email/verify', {
    ca: edgeCa,
    method: 'POST',
    body: JSON.stringify({ email, otp: code }),
  });
  check(
    'a student signed up through the old stack (mailed code)',
    verify.status === 200,
    String(verify.status),
  );
  const token = JSON.parse(verify.body ?? '{}').access_token;
  const applicant = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
  const inserted = psql(
    `set session_replication_role = replica;
update identity.applicant set profile_completed_at = now(), status = 'INTAKE_IN_PROGRESS', dob = '2000-01-01', citizenship_country = 'AZ', residence_country = 'AZ' where id = '${applicant}';
insert into apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status)
  values ('00000000-0000-4000-8000-000000000001', '${applicant}', gen_random_uuid(), gen_random_uuid(), 'seeded-programme', gen_random_uuid(), '2027-FALL', 'COLLECTING_DOCS');
insert into apps.slot_group (id, applicant_id, requirement_code) select gen_random_uuid(), '${applicant}', code from unnest(array['TRANSCRIPT_OF_RECORDS','SCHOOL_CERTIFICATE']) as code;
insert into ops.discrepancy_ticket (id, priority, category, dedupe_key, summary_struct) select gen_random_uuid(), 'P2', 'SEEDED', 'seeded:' || g, '{}' from generate_series(1, 2000) g;`,
  );
  check('rows seeded in identity, apps and ops', inserted.status === 0, inserted.stderr.slice(0, 300));
  const key = randomBytes(6).toString('hex');
  const stored = mc(
    // from a file, never `mc pipe`: for input of unknown size mc reserves a buffer of hundreds of MB
    `for b in ${BUCKETS.join(' ')}; do
  mc mb --ignore-existing root/$b >/dev/null
  head -c 1500000 /dev/urandom > /tmp/seeded && mc cp -q /tmp/seeded root/$b/seeded/${key}-binary >/dev/null
  printf 'seeded text for %s\\n' "$b" > /tmp/seeded && mc cp -q /tmp/seeded root/$b/seeded/${key}-text >/dev/null
done`,
  );
  check('objects stored in the four buckets', stored.status === 0, stored.stderr.slice(0, 300));
  return applicant;
}

const settingsNew = join(NEW_TREE, 'deploy/selfhost/generated', P);
const settingsOld = join(OLD_TREE, 'deploy/selfhost/generated', P);
const setting = (name) =>
  new RegExp(`^${name}=(.*)$`, 'm').exec(readFileSync(pathsFor(P).settings, 'utf8'))?.[1];
const statusRun = () => runScratch(NEW_TREE, P, ['status']);
const upRun = (...flags) => runScratch(NEW_TREE, P, ['up', ...flags, '--wait-timeout', '900']);

/** id, start time, state and health of every container of the project, by service. */
function containers() {
  const out = new Map();
  for (const name of lines([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${P}`,
    '--format',
    '{{.Names}}',
  ])) {
    // the whole object: a template that names `.State.Health` fails for a container without a health check (the one-shots)
    const info = JSON.parse(sh(['inspect', name]).stdout)[0];
    const service = info.Config.Labels['com.docker.compose.service'];
    const { Id: id } = info;
    const { StartedAt: started, Status: state } = info.State;
    const health = info.State.Health?.Status ?? '';
    if (composeServices('rehearsal').includes(service)) out.set(service, { id, started, state, health });
  }
  return out;
}
const ONE_SHOT = ['minio-init', 'migrate'];
/** What differs between two looks at the containers: recreated (another id), or a long-running one restarted. */
function changedContainers(before, after) {
  const recreated = [...before].filter(([s, c]) => after.get(s)?.id !== c.id).map(([s]) => s);
  const restarted = [...before]
    .filter(
      ([s, c]) => !ONE_SHOT.includes(s) && after.get(s)?.id === c.id && after.get(s)?.started !== c.started,
    )
    .map(([s]) => s);
  return { recreated: recreated.sort(), restarted: restarted.sort() };
}
const snapshot = () => ({
  containers: containers(),
  volumes: volumeNames(P).join(' '),
  record: recordBytes(P),
  settings: hashOf(pathsFor(P).settings),
  files: JSON.stringify([
    ...fingerprint(
      P,
      LAYOUT.manifest.filter((v) => volumeNames(P).includes(v)),
    ),
  ]),
});
function noop() {
  const before = snapshot();
  const r = upRun();
  const after = snapshot();
  const changed = changedContainers(before.containers, after.containers);
  check(
    `a second up: exit 0, no container recreated or restarted (${String(after.containers.size)} containers), same volumes, record, settings and secret files`,
    r.code === 0 &&
      after.containers.size === composeServices('rehearsal').length &&
      changed.recreated.length === 0 &&
      changed.restarted.length === 0 &&
      after.volumes === before.volumes &&
      after.record === before.record &&
      after.settings === before.settings &&
      after.files === before.files &&
      !/DOCUMENT_CHECKING was/.test(r.out),
    `recreated: ${changed.recreated.join() || 'none'}; restarted: ${changed.restarted.join() || 'none'}; ${r.code === 0 ? '' : tail(r)}`,
  );
}
/** `up --build` over unchanged sources: nothing of the deployment changes, but a rebuilt image has a new id (the build's provenance record and the web build id), so the first-party containers are recreated. */
function rebuild() {
  const before = snapshot();
  const r = upRun('--build');
  const after = snapshot();
  const changed = changedContainers(before.containers, after.containers);
  check(
    'up --build over unchanged sources: exit 0, same volumes, record and secret files',
    r.code === 0 &&
      after.volumes === before.volumes &&
      after.record === before.record &&
      after.files === before.files,
    r.code === 0 ? '' : tail(r),
  );
  console.log(
    `INFO up --build over unchanged sources recreated: ${changed.recreated.join(', ') || 'nothing'}`,
  );
}

/** A changed file of the tree, then `up`: which containers were recreated. The file is put back (and `up` run again) in any case. */
function changedFile(path, flags, expected) {
  const file = join(NEW_TREE, path);
  const original = readFileSync(file);
  const comment = path.endsWith('.mjs') ? '// scratch proof of T8 P6-7' : '# scratch proof of T8 P6-7';
  try {
    const before = containers();
    writeFileSync(file, Buffer.concat([original, Buffer.from(`${comment}\n`)]));
    const r = upRun(...flags);
    const changed = changedContainers(before, containers());
    check(
      `a change to ONLY ${path} recreates ${expected.join(', ')} on up${flags.length > 0 ? ` ${flags.join(' ')}` : ''} (the control of the no-op rows: this is what a difference looks like)`,
      r.code === 0 && expected.every((s) => changed.recreated.includes(s)),
      `recreated: ${changed.recreated.join() || 'none'}${r.code === 0 ? '' : ` | ${tail(r)}`}`,
    );
    return changed;
  } finally {
    writeFileSync(file, original);
  }
}

async function rehearsal() {
  console.log(`\n## 1. a real deployment of f26a3ae, seeded (project ${P})`);
  let r = runScratch(OLD_TREE, P, ['init', ...PORTS]);
  check('old init exits 0', r.code === 0, tail(r));
  r = runScratch(OLD_TREE, P, ['up', '--build', '--wait-timeout', '900']);
  check('old up --build: every service healthy', r.code === 0, tail(r));
  const before = volumeNames(P);
  check(
    'it has exactly the 14 volumes of that format',
    JSON.stringify(before) === JSON.stringify([...LEGACY_V1_VOLUMES.rehearsal].sort()),
    `${String(before.length)}: ${before.join(' ')}`,
  );
  await seed();
  // no writer while the state is recorded
  for (const service of ['edge', 'web-ssr', 'core', 'ops-api']) sh(['stop', container(service)]);
  const rowsBefore = rows();
  const objectsBefore = objects();
  const files = fingerprint(
    P,
    LAYOUT.manifest.filter((v) => before.includes(v)),
  );
  const seededTables = byTable(rowsBefore);
  console.log(
    `  before: ${String(rowsBefore.length)} rows in ${String(seededTables.size)} non-empty tables, ${String(objectsBefore.length)} objects, ${String(files.size)} files`,
  );
  r = runScratch(OLD_TREE, P, ['down']);
  check('old down stops it and keeps the data', r.code === 0);
  cpSync(settingsOld, settingsNew, { recursive: true });
  const checkingBefore = setting('DOCUMENT_CHECKING');

  console.log('\n## 2. ONE `up --build` with the current code');
  r = upRun('--build');
  check('up --build: exit 0', r.code === 0, tail(r));
  const after = volumeNames(P);
  check(
    `volumes: ${String(before.length)} -> ${String(after.length)}, the rehearsal set of the table (added: ${after.filter((v) => !before.includes(v)).join(', ')})`,
    before.length === 14 &&
      after.length === 18 &&
      JSON.stringify(after) === JSON.stringify([...volumesOf('rehearsal')].sort()) &&
      ADDED.every((v) => after.includes(v)),
  );
  check(
    'settings migrated once, and said so: DOCUMENT_CHECKING disabled -> enabled',
    checkingBefore === 'disabled' &&
      setting('DOCUMENT_CHECKING') === 'enabled' &&
      (r.out.match(/DOCUMENT_CHECKING was "disabled"/g) ?? []).length === 1,
  );
  compareFiles(
    'rehearsal',
    files,
    fingerprint(
      P,
      LAYOUT.manifest.filter((v) => before.includes(v)),
    ),
  );
  const healthy = containers();
  check(
    'every service of the table is healthy (one-shots exited 0)',
    composeServices('rehearsal').every((s) => {
      const c = healthy.get(s);
      return ONE_SHOT.includes(s) ? c?.state === 'exited' : c?.state === 'running' && c.health === 'healthy';
    }),
    [...healthy].map(([s, c]) => `${s}=${c.health || c.state}`).join(' '),
  );
  const rowsAfter = rows();
  const lost = missingFrom(rowsBefore, rowsAfter);
  const gained = missingFrom(rowsAfter, rowsBefore);
  console.log(`  rows gone or changed per table: ${describe(lost)}`);
  console.log(`  rows new per table: ${describe(gained)}`);
  check(
    `database rows: all ${String(rowsBefore.length)} rows of before are there unchanged (${String(seededTables.size)} tables compared row by row)`,
    lost.size === 0,
    describe(lost),
  );
  const objectsAfter = objects();
  const gone = objectsBefore.filter((object) => !objectsAfter.includes(object));
  // the curator writes one object of its own when it starts (it proves it can write); nothing else may be new
  const fresh = objectsAfter.filter((object) => !objectsBefore.includes(object));
  check(
    `stored objects: all ${String(objectsBefore.length)} of before are there with the same name and sha256; new: ${fresh.map((o) => o.split(' ')[0]).join(', ') || 'none'}`,
    objectsBefore.length === 8 &&
      gone.length === 0 &&
      fresh.every((object) => object.startsWith('wiki-snapshots/_health/curator-boot ')),
    gone.join(' ; '),
  );
  // failing controls: the two comparisons see one lost row and one lost object
  psql("delete from ops.discrepancy_ticket where dedupe_key = 'seeded:1'");
  const oneLess = missingFrom(rowsBefore, rows());
  check(
    'control: with one seeded row deleted the row comparison is red',
    oneLess.get('ops.discrepancy_ticket') === 1,
    describe(oneLess),
  );
  mc(`mc rm root/${objectsBefore[0].split(' ')[0]} >/dev/null`);
  const lostOne = objects();
  check(
    'control: with one object deleted the object comparison is red',
    objectsBefore.filter((object) => !lostOne.includes(object)).length === 1,
  );
  r = statusRun();
  const statusLines = r.out.split('\n');
  check(
    'selfhost:status is clean: exit 0, no Problems, a line for each of the services of the table',
    r.code === 0 &&
      !/Problems:/.test(r.out) &&
      composeServices('rehearsal').every((s) => statusLines.some((l) => l.startsWith(`  ${s.padEnd(14)} `))),
    `exit ${String(r.code)}`,
  );
  console.log(
    r.out
      .split('\n')
      .map((l) => `  | ${l}`)
      .join('\n'),
  );

  console.log('\n## 3. a second up is a no-op');
  noop();
  rebuild();

  console.log(
    '\n## 4. a change to only a mounted file or the egress rules reaches its container (failing controls of section 3)',
  );
  changedFile('deploy/selfhost/config/clamd.conf', [], ['clamd']);
  upRun();
  changedFile('deploy/images/clamd-guard/guard.mjs', [], ['clamd-guard']);
  upRun();
  const egress = 'deploy/images/curator-net/egress-rules.mjs';
  const original = readFileSync(join(NEW_TREE, egress));
  const refused = (() => {
    writeFileSync(
      join(NEW_TREE, egress),
      Buffer.concat([original, Buffer.from('// scratch proof of T8 P6-7\n')]),
    );
    try {
      return upRun();
    } finally {
      writeFileSync(join(NEW_TREE, egress), original);
    }
  })();
  check(
    'a change to only the egress rule file: a plain up refuses with IMAGES_OUTDATED',
    /IMAGES_OUTDATED/.test(refused.err + refused.out),
    tail(refused),
  );
  changedFile(egress, ['--build'], ['curator-net', 'curator']);
  r = upRun('--build');
  check('up --build with the file put back: healthy again', r.code === 0, tail(r));

  console.log('\n## 5. a stopped curator-net: the curator ends closed, and up brings both back');
  const curatorBefore = containers().get('curator');
  sh(['stop', container('curator-net')]);
  let curator;
  for (let i = 0; i < 40; i += 1) {
    await sleep(2000);
    curator = containers().get('curator');
    if (curator.state !== 'running') break;
  }
  const routes = sh(['exec', container('curator'), 'cat', '/proc/net/route']);
  check(
    'with the sidecar stopped the curator does not stay serving: it is not running (exited or restarting), so it has no network at all',
    curator.state !== 'running' && routes.status !== 0,
    `curator ${curator.state} (was ${curatorBefore.state}/${curatorBefore.health}); curator-net ${containers().get('curator-net').state}`,
  );
  const log = sh(['logs', '--since', '3m', container('curator')]);
  console.log(
    `  curator said: ${`${log.stdout}${log.stderr}`.split('\n').filter(Boolean).slice(-3).join(' / ').slice(0, 400)}`,
  );
  r = statusRun();
  check(
    'status shows the stopped services as not running, never healthy, and exits 4',
    r.code === 4 && /^ {2}curator-net +exited/m.test(r.out) && !/^ {2}curator(-net)? +.*healthy/m.test(r.out),
    r.out
      .split('\n')
      .filter((l) => /^ {2}curator/.test(l))
      .join(' / '),
  );
  r = upRun();
  const back = containers();
  check(
    'pnpm selfhost:up brings both back, healthy, in one namespace',
    r.code === 0 &&
      back.get('curator').health === 'healthy' &&
      back.get('curator-net').health === 'healthy' &&
      sh(['exec', container('curator'), 'readlink', '/proc/self/ns/net']).stdout ===
        sh(['exec', container('curator-net'), 'readlink', '/proc/self/ns/net']).stdout,
    r.code === 0 ? '' : tail(r),
  );

  console.log('\n## 6. status over a failed one-shot (minio-init), through the command');
  sh(['stop', container('minio')]);
  const ran = sh(['start', '-a', container('minio-init')]);
  r = statusRun();
  const line = r.out.split('\n').find((l) => l.startsWith('  minio-init ')) ?? '';
  check(
    'minio-init that failed (no MinIO to reach) reads exited with its code, and is a named problem; exit 4',
    ran.status !== 0 &&
      r.code === 4 &&
      /exited, exit code [1-9]/.test(line) &&
      /minio-init: exited, exit code [1-9]/.test(r.out),
    line.trim(),
  );
  r = upRun();
  check('up repairs it', r.code === 0, tail(r));
  r = statusRun();
  check(
    'control: after that, minio-init reads exit code 0 and status is clean again',
    r.code === 0 && /^ {2}minio-init +exited, exit code 0$/m.test(r.out),
  );
}

try {
  for (const project of [P, L]) {
    rmSync(join(NEW_TREE, 'deploy/selfhost/generated', project), { recursive: true, force: true });
    rmSync(join(OLD_TREE, 'deploy/selfhost/generated', project), { recursive: true, force: true });
  }
  if (WANTED.includes('live')) {
    try {
      live();
    } finally {
      removeProject(L);
    }
  }
  if (WANTED.includes('rehearsal')) {
    try {
      await rehearsal();
    } finally {
      console.log('\n## cleanup (exact names)');
      runScratch(NEW_TREE, P, ['down']);
      removeProject(P);
    }
  }
} catch (error) {
  console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
  results.push(false);
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${String(results.length - failed)} passed, ${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);
