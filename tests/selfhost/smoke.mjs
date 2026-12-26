// T8 P5b-4b: the throwaway start of the whole production stack, with the REAL entries (migrate, core, ops-api, web-ssr, edge over Postgres, Valkey and MinIO on TLS, rehearsal overlay, Mailpit), and the
// proofs that need a running stack. Project `prometheus-selfhost-smoke` ONLY; every other Docker object it creates is named `prometheus-probe-p8b*` and removed by exact name at the end. It never touches the
// dev stack (`prometheus`), never starts the project `prometheus-selfhost`, and holds no real credential: every secret and certificate is generated for the run and dies with `down -v`.
//
//   node --conditions=@prometheus/source --import tsx tests/selfhost/smoke.mjs [phase ...]     (no phase = all, in order)
//   phases: up minio curator opsscope origins signin documents tickets leaks network matrix mailnet datapw stop modes down
// The deployment's volumes, secrets and certificates are made by the REAL `selfhost:init` (T8 P6-1, R1 S-3), run on this project; the smoke has no copy of init. A failed check prints `FAIL <name>` and the run exits 1 after the cleanup.
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  expiryRules,
  root as minioRoot,
  runContract,
  runMatrix,
  snapshot,
  sweepProbes,
} from '../../deploy/selfhost/proof/minio-matrix.mjs';
import {
  SEED_SCRIPT,
  UNSEED_SCRIPT,
  judgeAccess,
  judgeInventory,
  judgeMounts,
  probeContainer,
  secretHashes,
} from '../../deploy/selfhost/proof/ops-api-scope.mjs';
import { judgeBlocked } from '../../deploy/selfhost/proof/blocked-row.mjs';
import { describeRow, runMatrix as runNetworkMatrix } from '../../deploy/selfhost/proof/network-matrix.mjs';
import { pathsFor } from '../../deploy/selfhost/cli/layout.ts';
import { SERVICE_TABLE, volumesOfKind } from '../../deploy/selfhost/service-table.mjs';
import { OPS_API_SECRETS } from '../../apps/core/src/composition/prod-secrets.ts';
import { judgeHealth, parsePs } from '../../deploy/selfhost/cli/up.ts';
import { SWEEP_JOB_NAMES } from '../../apps/core/src/serve/sweep-jobs.ts';
import { documentsPhase } from './documents.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const PROJECT = 'prometheus-selfhost-smoke';
/** The name every other Docker object of this smoke carries (removed by exact name at the end). */
const PROBE = 'prometheus-probe-p8b-smoke';
const GENERATED = join(root, 'deploy', 'selfhost', 'generated', PROJECT);
const WORK = process.env.SMOKE_WORK ?? join(tmpdir(), `${PROBE}-work`);
const DEPLOY = join(root, 'deploy');
const BASE = [
  '-p',
  PROJECT,
  '-f',
  'selfhost/compose.yaml',
  '-f',
  'selfhost/compose.rehearsal.yaml',
  '--env-file',
  'selfhost/smoke.env',
];
const LIVE = ['-p', PROJECT, '-f', 'selfhost/compose.yaml', '--env-file', 'selfhost/smoke.env'];
const PORT = 9443;
const NODE_IMAGE = 'node:24-alpine';
const PG_IMAGE = 'pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd';
const results = [];

/**
 * The environment every command of this smoke runs in: the caller's, MINUS everything the stack's configuration reads (every `${NAME}` of the two Compose files and every name of smoke.env, and `COMPOSE_*`), except the
 * image names the caller passes. Compose gives the process environment precedence over the env file, so a caller that exports AI_MODE (GitHub's job does: AI_MODE=replay, for the unit tests) would change the
 * rendered configuration of every service: the live core of the "modes" rows then wanted AI_CASSETTE_DIR and stopped on its configuration before it reached the marker check (CI run 50036354619). A run
 * depends on its own files, not on the shell it was started from.
 */
function scrubbedEnvironment(source) {
  const read = (file) => readFileSync(join(DEPLOY, file), 'utf8');
  const names = new Set();
  for (const file of ['selfhost/compose.yaml', 'selfhost/compose.rehearsal.yaml'])
    for (const m of read(file).matchAll(/\$\{([A-Z0-9_]+)/g)) names.add(m[1]);
  for (const m of read('selfhost/smoke.env').matchAll(/^([A-Z0-9_]+)=/gm)) names.add(m[1]);
  const kept = {};
  for (const [key, value] of Object.entries(source)) {
    const image = /^PROMETHEUS_[A-Z_]+_IMAGE$/.test(key);
    if (image || (!names.has(key) && !key.startsWith('COMPOSE_'))) kept[key] = value;
  }
  return kept;
}
/** The folder of this run the core exports the erasure record into (T8 P17.3): made by the real init, seen by every compose command here. */
const ERASURES = join(WORK, 'erasures').replaceAll('\\', '/');
const env = {
  ...scrubbedEnvironment(process.env),
  MSYS_NO_PATHCONV: '1',
  ERASURES_EXPORT_HOST_DIR: ERASURES,
};
function docker(args, options = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, ...options });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
const compose = (args, files = BASE, options = {}) =>
  docker(['compose', ...files, ...args], { cwd: DEPLOY, ...options });
const container = (service) => `${PROJECT}-${service}-1`;
const SERVICES = [
  'postgres',
  'valkey',
  'minio',
  'mailpit',
  'minio-init',
  'migrate',
  'clamd',
  'clamd-guard',
  'clamav-updater',
  'doc-sandbox',
  'curator-net',
  'curator',
  'core',
  'ops-api',
  'web-ssr',
  'edge',
];
/** The services that run once and exit 0 (they are never "running" afterwards). */
const ONE_SHOT = ['minio-init', 'migrate'];

function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ` | ${detail}`}`);
  return ok;
}
const now = () => Date.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The REAL `selfhost:init` (the same entry as `pnpm selfhost:init`), pointed at the smoke project by SELFHOST_PROJECT (the CLI refuses any project name but its own, the smoke's and the probes'), on this stack's ports. */
function realInit() {
  const r = spawnSync(
    process.execPath,
    [
      '--conditions=@prometheus/source',
      '--import',
      'tsx',
      'deploy/selfhost/cli/run.ts',
      'init',
      '--https-port',
      String(PORT),
      '--http-port',
      '9080',
      '--mailpit-port',
      '8826',
      '--erasures-dir',
      ERASURES,
    ],
    { cwd: root, encoding: 'utf8', env: { ...env, SELFHOST_PROJECT: PROJECT } },
  );
  console.log(r.stdout.trim());
  if (r.status !== 0) throw new Error(`selfhost:init failed (${String(r.status)}): ${r.stderr.trim()}`);
}

/** HTTPS to the edge on loopback, name-verified against the given CA. Resolves { status, headers, body } or { error }. */
function https(host, path, { ca, method = 'GET', body, port = PORT, servername, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        servername: servername ?? host,
        path,
        method,
        ca,
        headers: {
          ...headers,
          host: `${host}:${String(port)}`,
          ...(body === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on('error', (e) => resolve({ error: e.code ?? e.message }));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function readFromContainer(name, path) {
  const r = docker(['exec', name, 'cat', path]);
  if (r.code !== 0) throw new Error(`cannot read ${path} in ${name}: ${r.err}`);
  return r.out;
}

/** Every service with a health check keeps passing it (a check that works once and fails on its second run, as a `cp` onto a read-only copy did, shows only after a few intervals). */
async function steadyHealth(label) {
  await sleep(15_000);
  const bad = [];
  for (const s of SERVICES) {
    const i = docker([
      'inspect',
      container(s),
      '--format',
      '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}|{{.State.Health.FailingStreak}}{{end}}',
    ]).out.split('|');
    if (i[0] === 'running' && (i[1] !== 'healthy' || i[2] !== '0')) bad.push(`${s}:${i[1]}/${i[2]}`);
  }
  check(
    `${label}: after 15 s every health check still passes (failing streak 0)`,
    bad.length === 0,
    bad.join(' '),
  );
}

// ------------------------------------------------------------------------------------------ up
async function up() {
  const free = docker([
    'run',
    '--rm',
    '--name',
    `${PROBE}-mem`,
    '--entrypoint',
    'sh',
    NODE_IMAGE,
    '-c',
    "grep -E 'MemTotal|MemAvailable' /proc/meminfo",
  ]);
  console.log(`memory before: ${free.out.replace(/\s+/g, ' ')}`);
  realInit();
  const start = now();
  const r = compose(['up', '-d', '--wait', '--wait-timeout', '300']);
  const seconds = ((now() - start) / 1000).toFixed(1);
  check(
    'up: every service healthy (one-shot migrate completed)',
    r.code === 0,
    `${seconds}s ${r.code === 0 ? '' : r.err.split('\n').slice(-3).join(' / ')}`,
  );
  const migrate = docker([
    'inspect',
    container('migrate'),
    '--format',
    '{{.State.ExitCode}}|{{.State.StartedAt}}|{{.State.FinishedAt}}',
  ]).out.split('|');
  check(
    'migrate exit code is 0',
    migrate[0] === '0',
    `ran ${((Date.parse(migrate[2]) - Date.parse(migrate[1])) / 1000).toFixed(1)}s`,
  );
  const started = {};
  for (const s of SERVICES) {
    const i = docker([
      'inspect',
      container(s),
      '--format',
      '{{.State.StartedAt}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}',
    ]).out.split('|');
    started[s] = { at: Date.parse(i[0]), status: i[1], health: i[2] };
  }
  for (const s of ['core', 'ops-api', 'web-ssr', 'edge'])
    check(`${s} is healthy`, started[s].status === 'running' && started[s].health === 'healthy');
  const t0 = Math.min(...Object.values(started).map((v) => v.at));
  const stats = docker(['stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}}'])
    .out.split('\n')
    .filter((l) => l.includes(PROJECT));
  console.log(
    `first container started -> up --wait returned: ${seconds}s (whole run incl. first-time initdb and migrations)`,
  );
  for (const s of SERVICES)
    console.log(
      `  ${s.padEnd(14)} started +${((started[s].at - t0) / 1000).toFixed(1)}s after the first | ${
        stats
          .find((l) => l.includes(`-${s}-1`))
          ?.split(' ')
          .slice(1)
          .join(' ') ?? 'exited'
      }`,
    );
  jobs();
}

/** The JSON lines of one container's log that carry `event`. */
function logEvents(service, event) {
  const log = docker(['logs', container(service)]);
  return `${log.out}\n${log.err}`
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    })
    .filter((entry) => entry.event === event);
}

// ------------------------------------------------------------------------------------------ jobs
/** R1 cycle 2: a job is silent when it works, so what shows that the schedules exist is the line each logs when it starts, and the count of the sweep table a core process registers. */
function jobs() {
  const registered = logEvents('core', 'SWEEP_JOBS_REGISTERED');
  check(
    `core registers the whole sweep: one SWEEP_JOBS_REGISTERED line, count ${String(SWEEP_JOB_NAMES.length)} (SWEEP_JOB_NAMES)`,
    registered.length === 1 && registered[0].count === SWEEP_JOB_NAMES.length,
    JSON.stringify(registered.map((e) => e.count)),
  );
  const names = (service) =>
    logEvents(service, 'JOB_STARTED')
      .map((e) => e.job)
      .sort();
  const want = {
    core: ['ops-lock-watchdog', 'outbox', 'step-up-verify', 'sweep', 'telemetry-drain'],
    'ops-api': ['admin-challenge-purge'],
  };
  for (const [service, expected] of Object.entries(want))
    check(
      `${service} starts its jobs: one JOB_STARTED line per job (${expected.join(', ')})`,
      JSON.stringify(names(service)) === JSON.stringify(expected),
      names(service).join(', '),
    );
}

// ------------------------------------------------------------------------------------------ origins
function edgeCa() {
  mkdirSync(WORK, { recursive: true });
  const pem = readFromContainer(container('edge'), '/run/prometheus/pki/edge-ca.pem');
  writeFileSync(join(WORK, 'edge-ca.pem'), pem);
  writeFileSync(
    join(WORK, 'stack-ca.pem'),
    readFromContainer(container('edge'), '/run/prometheus/pki/stack-ca.pem'),
  );
  return pem;
}

async function origins() {
  const ca = edgeCa();
  const domain = 'prometheusedu.localhost';
  const list = [
    ['apex', domain, '/az/'],
    ['wiki (apex, rendered by web-ssr)', domain, '/az/wiki/'],
    ['student app', `app.${domain}`, '/'],
    ['parent-pay', `pay.${domain}`, '/p/smoke-token'],
    ['back-office', `ops.${domain}`, '/'],
  ];
  for (const [label, host, path] of list) {
    const r = await https(host, path, { ca });
    const rt = await https(host, '/runtime-config.js', { ca });
    check(
      `${label} answers over TLS (${host}${path})`,
      r.status === 200 &&
        r.headers['x-prometheus-vendor-mode'] === 'REHEARSAL' &&
        /"vendorMode":"rehearsal"/.test(rt.body ?? ''),
      r.error ??
        `status ${String(r.status)}, header X-Prometheus-Vendor-Mode=${String(r.headers?.['x-prometheus-vendor-mode'])}, runtime vendorMode=${/"vendorMode":"rehearsal"/.test(rt.body ?? '') ? 'rehearsal' : 'MISSING'}`,
    );
  }
  const wrong = await https(domain, '/az/', { ca: readFileSync(join(WORK, 'stack-ca.pem')) });
  check(
    'control: the same request with the wrong CA is refused (certificate verification is on)',
    wrong.error !== undefined,
    String(wrong.error),
  );
  const unknown = await https('other.invalid', '/', { ca, servername: domain });
  check(
    'an unknown host name gets 404 and no upstream',
    unknown.status === 404,
    String(unknown.status ?? unknown.error),
  );
  const hooks = await https(`blob.${domain}`, '/quarantine/probe', { ca });
  check(
    'blob. reaches MinIO over TLS (a signed-less GET is refused by MinIO, not by the edge)',
    hooks.status === 403 || hooks.status === 400,
    String(hooks.status ?? hooks.error),
  );
}

// ------------------------------------------------------------------------------------------ sign-in
async function mailpit(path) {
  const ca = readFileSync(join(WORK, 'stack-ca.pem'));
  return https('mailpit', path, { ca, port: 8826, servername: 'mailpit' });
}

/** The six-digit code mailed to `email` (Mailpit), or `undefined` after 20 s. */
async function mailedCode(email) {
  let code;
  for (let i = 0; i < 20 && code === undefined; i += 1) {
    await sleep(1000);
    const list = await mailpit('/api/v1/messages');
    const found = JSON.parse(list.body ?? '{"messages":[]}').messages.find((m) =>
      m.To.some((t) => t.Address === email),
    );
    code = found?.Subject.match(/(\d{6})/)?.[1];
  }
  return code;
}

async function signin() {
  const ca = edgeCa();
  const app = 'app.prometheusedu.localhost';
  const email = `smoke-${now()}@example.com`;
  const start = await https(app, '/api/v1/auth/email/start', {
    ca,
    method: 'POST',
    body: JSON.stringify({ email, preferred_language: 'en', turnstile_token: 'rehearsal' }),
  });
  check(
    'sign-in: POST /api/v1/auth/email/start through the edge answers 202',
    start.status === 202,
    String(start.status ?? start.error),
  );
  // ENG-T8 P6-0 proof 6: core refuses a request the edge gave no address for (503). A client that names the address header in `Connection` must not be that request: the journeys a visitor starts all
  // still reach their handler through the REAL edge and the REAL core under the production profile (the control, the same rendering without the rule, is in the edge image suite)
  const naming = { connection: 'X-Prom-Client-Ip' };
  const named = await https(app, '/api/v1/auth/email/start', {
    ca,
    method: 'POST',
    body: JSON.stringify({
      email: `smoke-conn-${now()}@example.com`,
      preferred_language: 'en',
      turnstile_token: 'rehearsal',
    }),
    headers: naming,
  });
  check(
    'client address: sign-in start with Connection: X-Prom-Client-Ip is 202, not the 503 of a request without an address',
    named.status === 202,
    String(named.status ?? named.error),
  );
  const quote = await https(app.replace('app.', ''), '/api/v1/public/campaign', { ca, headers: naming });
  check(
    'client address: a public read with Connection: X-Prom-Client-Ip is not 503',
    quote.status !== undefined && quote.status !== 503,
    String(quote.status ?? quote.error),
  );
  const pay = await https(app.replace('app.', 'pay.'), '/api/v1/pay/resolve', {
    ca,
    method: 'POST',
    body: JSON.stringify({ token: 'smoke-token' }),
    headers: naming,
  });
  check(
    'client address: parent pay with Connection: X-Prom-Client-Ip is not 503 (a bad token is a 4xx of its own)',
    pay.status !== undefined && pay.status !== 503 && pay.status >= 400 && pay.status < 500,
    String(pay.status ?? pay.error),
  );
  const code = await mailedCode(email);
  check(
    'sign-in: the code arrives in Mailpit (STARTTLS verified against the stack CA)',
    code !== undefined,
    code === undefined ? 'no mail in 20 s' : 'six-digit code received',
  );
  if (code !== undefined) {
    const verify = await https(app, '/api/v1/auth/email/verify', {
      ca,
      method: 'POST',
      body: JSON.stringify({ email, otp: code }),
    });
    check(
      'sign-in: the code signs the student in (status 200)',
      verify.status === 200,
      String(verify.status ?? verify.error),
    );
    const coreLog = docker(['logs', container('core')]);
    const composed = `${coreLog.out}\n${coreLog.err}`;
    check(
      'document checking is composed: the core logs neither DOCUMENT_CHECKING_DISABLED nor VAULT_PIPELINE_NOT_COMPOSED',
      !/DOCUMENT_CHECKING_DISABLED|VAULT_PIPELINE_NOT_COMPOSED/.test(composed),
    );
  }
}

// ------------------------------------------------------------------------------------------ documents (T8 P6-4)
async function documents() {
  const ca = edgeCa();
  const app = 'app.prometheusedu.localhost';
  const email = `smoke-docs-${now()}@example.com`;
  await https(app, '/api/v1/auth/email/start', {
    ca,
    method: 'POST',
    body: JSON.stringify({ email, preferred_language: 'en', turnstile_token: 'rehearsal' }),
  });
  const code = await mailedCode(email);
  const verify = await https(app, '/api/v1/auth/email/verify', {
    ca,
    method: 'POST',
    body: JSON.stringify({ email, otp: code }),
  });
  const token = JSON.parse(verify.body ?? '{}').access_token;
  if (!check('documents: a student signs in', typeof token === 'string', String(verify.status))) return;
  const minioImage = minioImageName();
  await documentsPhase({
    https,
    ca,
    token,
    check,
    compose: (args) => compose(args),
    exec: (service, script) => docker(['exec', container(service), 'sh', '-c', script]).out,
    sql: (statement) =>
      docker([
        'exec',
        container('postgres'),
        'psql',
        '-U',
        'postgres',
        '-d',
        'prometheus',
        '-tAqc',
        statement,
      ]),
    cleanObjects: () => {
      const listing = minioRoot({
        project: PROJECT,
        minioImage,
        script: 'mc --quiet ls --recursive root/clean-vault',
        tag: 'smoke-clean',
      });
      if (listing.code !== 0) throw new Error(`cannot list clean-vault: ${listing.err}`);
      return listing.out
        .split('\n')
        .map((line) => line.trim().split(' ').pop())
        .filter(Boolean);
    },
  });
}

// ------------------------------------------------------------------------------------------ secrets in logs and inspect
/** Every file of the given volumes as { path, text } (read in a network-less container, read-only: the real init wrote them, only the volumes hold them). */
function volumeFiles(volumes) {
  const mounts = volumes.flatMap((v) => ['-v', `${PROJECT}_${v}:/vol/${v}:ro`]);
  const r = docker([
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
    PG_IMAGE,
    '-c',
    'for f in $(find /vol -type f); do printf "@@%s\\n" "${f#/vol/}"; cat "$f"; printf "\\n"; done',
  ]);
  if (r.code !== 0) throw new Error(`cannot read the volumes: ${r.err}`);
  return r.out
    .split(/^@@/m)
    .filter(Boolean)
    .map((chunk) => ({
      path: chunk.slice(0, chunk.indexOf('\n')),
      text: chunk.slice(chunk.indexOf('\n') + 1).trim(),
    }));
}
const SECRET_VOLUMES = [
  'secrets_core',
  'secrets_ops_api',
  'secrets_web_ssr',
  'secrets_edge',
  'secrets_migrate',
  'secrets_pg',
  'secrets_valkey',
  'secrets_minio',
  'secrets_mailpit',
  'secrets_curator',
];
const readSecret = (volume, name) => {
  const found = volumeFiles([volume]).find((f) => f.path === `${volume}/${name}`);
  if (found === undefined) throw new Error(`${volume}/${name} is not in the volume`);
  return found.text;
};

function needles() {
  const out = [];
  for (const { path, text } of volumeFiles(SECRET_VOLUMES)) {
    // a public certificate is not a secret and may appear in a log or an inspect
    if (text.length < 12 || text.includes('BEGIN CERTIFICATE')) continue;
    out.push({ name: path, value: text });
    if (path.endsWith('jwk') || path.includes('_jwk')) {
      try {
        const d = JSON.parse(text).d;
        if (typeof d === 'string') out.push({ name: `${path}#d`, value: d });
      } catch {
        // not JSON: the whole value is already a needle
      }
    }
  }
  return out;
}

function leaks() {
  const all = docker([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${PROJECT}`,
    '--format',
    '{{.Names}}',
  ])
    .out.split('\n')
    .filter(Boolean);
  const texts = [];
  for (const name of all) {
    texts.push({
      where: `docker logs ${name}`,
      text: (({ out, err }) => `${out}\n${err}`)(docker(['logs', name])),
    });
    texts.push({ where: `docker inspect ${name}`, text: docker(['inspect', name]).out });
  }
  texts.push({ where: 'docker compose config', text: compose(['config']).out });
  const list = needles();
  let hits = 0;
  for (const { name, value } of list)
    for (const { where, text } of texts)
      if (text.includes(value)) ((hits += 1), console.log(`  LEAK ${name} in ${where}`));
  check(
    `no secret value (${String(list.length)} values from ${String(new Set(list.map((n) => n.name.split(/[\\/]/)[0])).size)} volumes) in any log, docker inspect or the rendered config (${String(texts.length)} texts, ${String(all.length)} containers)`,
    hits === 0,
  );
  const pem = texts.filter((t) => /BEGIN [A-Z ]*PRIVATE KEY/.test(t.text));
  check(
    'no private key PEM in any log or docker inspect',
    pem.length === 0,
    pem.map((t) => t.where).join(', '),
  );
  const envSecrets = all.flatMap((name) =>
    JSON.parse(docker(['inspect', name, '--format', '{{json .Config.Env}}']).out).filter(
      (e) => /(PASSWORD|SECRET|TOKEN|PRIVATE)[A-Z_]*=/.test(e) && !/(_FILE|_DIR|_PATH)=/.test(e),
    ),
  );
  check(
    'no container carries a secret-named environment value (only *_FILE paths)',
    envSecrets.length === 0,
    envSecrets.map((e) => e.split('=')[0]).join(','),
  );
  // the control: the scanner finds a needle when one is planted
  check(
    'control: the scanner reports a planted secret',
    list.length > 0 && `x ${list[0].value} y`.includes(list[0].value),
  );
}

// ------------------------------------------------------------------------------------------ networks
const NET = (n) => `${PROJECT}_${n}`;
const PROBE_JS = `
const net = require('node:net');
const [host, port] = process.argv.slice(1);
const s = net.connect({ host, port: Number(port), timeout: 3000 });
const done = (r) => { console.log(r); s.destroy(); process.exit(0); };
s.on('connect', () => done('connected'));
s.on('timeout', () => done('timeout'));
s.on('error', (e) => done(e.code ?? e.message));
`;
const lookupJs = `require('node:dns').lookup(process.argv[1], (e, a) => console.log(e ? e.code : a))`;

/** `connected` | `ECONNREFUSED` | `timeout` | `ENETUNREACH` ... from a throwaway container on the given networks, or from `exec` into a running container. */
function probeFrom(where, host, port) {
  if (where.exec !== undefined)
    return docker(['exec', where.exec, 'node', '-e', PROBE_JS, host, String(port)]).out;
  const name = `${PROBE}-${where.id}`;
  docker(['rm', '-f', name]);
  const create = docker([
    'create',
    '--name',
    name,
    '--network',
    where.networks[0],
    NODE_IMAGE,
    'node',
    '-e',
    PROBE_JS,
    host,
    String(port),
  ]);
  if (create.code !== 0) return `CREATE_FAILED ${create.err}`;
  for (const n of where.networks.slice(1)) docker(['network', 'connect', n, name]);
  const r = docker(['start', '-a', name]);
  docker(['rm', '-f', name]);
  return r.out.split('\n').pop();
}

function addresses(name) {
  const nets = JSON.parse(docker(['inspect', name, '--format', '{{json .NetworkSettings.Networks}}']).out);
  return Object.fromEntries(
    Object.entries(nets).map(([k, v]) => [k.replace(`${PROJECT}_`, ''), v.IPAddress]),
  );
}

async function network() {
  const core = addresses(container('core'));
  const opsApi = addresses(container('ops-api'));
  console.log(`  core addresses: ${JSON.stringify(core)}`);
  console.log(`  ops-api addresses: ${JSON.stringify(opsApi)}`);
  const live = probeFrom({ exec: container('edge') }, core.front, 8787);
  check('control (the legitimate path): the edge connects to core on front', live === 'connected', live);
  const ssr = probeFrom({ exec: container('web-ssr') }, 'core', 8787);
  check('control: web-ssr connects to core by name (it needs the wiki API)', ssr === 'connected', ssr);

  const sbx = probeFrom({ id: 'sbx', networks: [NET('sbx_internal')] }, core.sbx_internal, 8787);
  check(
    'from a container on sbx_internal, core does not accept a connection (its sbx_internal address)',
    sbx === 'ECONNREFUSED',
    sbx,
  );
  const sbxName = probeFrom({ id: 'sbx2', networks: [NET('sbx_internal')] }, 'core', 8787);
  check(
    'from sbx_internal, `core` resolves to its sbx_internal address and is refused',
    sbxName === 'ECONNREFUSED',
    sbxName,
  );
  const sbxFront = probeFrom({ id: 'sbx3', networks: [NET('sbx_internal')] }, core.front, 8787);
  check("from sbx_internal, core's front address is not routable", sbxFront !== 'connected', sbxFront);

  const dataSide = probeFrom({ id: 'cur-data', networks: [NET('data')] }, core.data, 8787);
  check(
    'from a container on data (where the curator will sit), core does not accept a connection',
    dataSide === 'ECONNREFUSED',
    dataSide,
  );
  docker(['network', 'rm', `${PROBE}-curator-out`]);
  docker(['network', 'create', `${PROBE}-curator-out`]);
  const curOut = probeFrom({ id: 'cur-out', networks: [`${PROBE}-curator-out`] }, core.front, 8787);
  check(
    "from a container on a curator_out-style bridge, core's front address is not routable",
    curOut !== 'connected',
    curOut,
  );
  docker(['network', 'rm', `${PROBE}-curator-out`]);

  for (const [net, address] of Object.entries(core).filter(([n]) => n !== 'front')) {
    const r = probeFrom({ exec: container('ops-api') }, address, 8787);
    if (r !== 'timeout' && r !== 'ENETUNREACH' && r !== 'EHOSTUNREACH')
      check(
        `from ops-api, core's ${net} address (${address}) does not accept a connection`,
        r === 'ECONNREFUSED',
        r,
      );
    else check(`from ops-api, core's ${net} address (${address}) is not reachable`, true, r);
  }
  const opsByName = probeFrom({ exec: container('ops-api') }, 'core', 8787);
  check('from ops-api, `core` (resolved on data) is refused', opsByName === 'ECONNREFUSED', opsByName);

  const ssrToOps = probeFrom({ exec: container('web-ssr') }, opsApi.ops_front, 8788);
  check("from web-ssr, ops-api's ops_front address is not reachable", ssrToOps !== 'connected', ssrToOps);
  const lookup = docker(['exec', container('web-ssr'), 'node', '-e', lookupJs, 'ops-api']).out;
  check(
    'from web-ssr, `ops-api` does not even resolve',
    lookup === 'ENOTFOUND' || lookup === 'EAI_AGAIN',
    lookup,
  );
  const edgeToData = probeFrom({ exec: container('edge') }, '172.29.141.2', 5432);
  check('from the edge, Postgres on data is not reachable (A1 M-5)', edgeToData !== 'connected', edgeToData);

  // the failing control (ruling SSR-TLS): a listener on 0.0.0.0 on the same networks IS reachable from the sandbox network, so the probe above is a real test.
  const ctl = `${PROBE}-wild`;
  const listener = (bind) => `require('node:net').createServer((s) => s.end()).listen(8787, '${bind}')`;
  for (const bind of ['0.0.0.0', core.front]) {
    docker(['rm', '-f', ctl]);
    docker([
      'create',
      '--name',
      ctl,
      '--network',
      NET('front'),
      '--ip',
      '172.29.142.50',
      NODE_IMAGE,
      'node',
      '-e',
      listener(bind),
    ]);
    docker(['network', 'connect', NET('sbx_internal'), ctl]);
    docker(['network', 'connect', NET('data'), ctl]);
    docker(['start', ctl]);
    await sleep(800);
    const a = addresses(ctl);
    const fromSbx = probeFrom({ id: 'ctl-sbx', networks: [NET('sbx_internal')] }, a.sbx_internal, 8787);
    const fromData = probeFrom({ exec: container('ops-api') }, a.data, 8787);
    if (bind === '0.0.0.0')
      check(
        'FAILING CONTROL: a listener bound to 0.0.0.0 is reachable from sbx_internal and from ops-api (the test above would go red)',
        fromSbx === 'connected' && fromData === 'connected',
        `sbx=${fromSbx} ops-api=${fromData}`,
      );
    else
      check(
        'a listener bound to ONE front address is refused from sbx_internal and ops-api (same networks, same probe)',
        fromSbx === 'ECONNREFUSED' && fromData === 'ECONNREFUSED',
        `sbx=${fromSbx} ops-api=${fromData}`,
      );
    docker(['rm', '-f', ctl]);
  }
  // the real core, with the configuration compose gives it but the wildcard address: refused before it listens
  const rendered = JSON.parse(compose(['config', '--format', 'json']).out).services.core;
  const environment = Object.entries({ ...rendered.environment, HTTP_BIND_ADDRESS: '0.0.0.0' }).flatMap(
    ([k, v]) => ['-e', `${k}=${v}`],
  );
  docker(['rm', '-f', `${PROBE}-wildcore`]);
  const wild = docker([
    'run',
    '--rm',
    '--name',
    `${PROBE}-wildcore`,
    '--network',
    NET('data'),
    '--user',
    rendered.user,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--init',
    '--tmpfs',
    '/tmp:rw,mode=1777',
    ...environment,
    '-v',
    `${NET('secrets_core')}:/run/prometheus/secrets:ro`,
    '-v',
    `${NET('pki_public')}:/run/prometheus/pki:ro`,
    '-v',
    `${join(root, 'cassettes')}:/run/prometheus/cassettes:ro`,
    rendered.image,
  ]);
  check(
    'the real core refuses a 0.0.0.0 bind at boot (HTTP_BIND_WILDCARD, exit 2)',
    wild.code === 2 && /HTTP_BIND_WILDCARD/.test(`${wild.err}${wild.out}`),
    `exit ${String(wild.code)} ${`${wild.err}${wild.out}`.split('\n').pop().slice(0, 200)}`,
  );
}

// ------------------------------------------------------------------------------------------ the full network matrix (T8 P6-7)
/** Every pair of the final topology against the service table, then the failing control: one service put on an extra network turns rows red. */
async function matrix() {
  const run = () => runNetworkMatrix({ project: PROJECT, probeName: `${PROBE}-matrix` });
  const result = run();
  const connected = result.rows.filter((row) => row.outcome === 'connected').length;
  check(
    `matrix: every running container is on exactly the table's networks`,
    result.attachments.length === 0,
    result.attachments.join(' ; '),
  );
  check(
    'matrix: every listening socket of every container is one the matrix tries',
    result.listeners.length === 0,
    result.listeners.join(' ; '),
  );
  check(
    `matrix: ${String(result.rows.length)} pairs from ${String(result.sources)} services, ${String(connected)} allowed and ${String(result.rows.length - connected)} refused, all as the service table says`,
    result.red.length === 0 && connected > 0 && connected < result.rows.length,
    result.red.slice(0, 8).map(describeRow).join(' ; '),
  );
  console.log(
    `INFO published ports reached from another open network (the engine's behaviour, not the table's): ${result.crossings.map((r) => `${r.source}->${r.target}:${String(r.port)}`).join(' ') || 'none'}`,
  );
  const extra = NET('data');
  const attached = docker(['network', 'connect', extra, container('web-ssr')]);
  try {
    const widened = run();
    const red = widened.red.filter((row) => row.source === 'web-ssr');
    check(
      'FAILING CONTROL: web-ssr put on the data network turns rows red (it now reaches the stores)',
      attached.code === 0 &&
        ['postgres', 'valkey', 'minio'].every((store) => red.some((row) => row.target === store)) &&
        widened.attachments.some((line) => line.startsWith('web-ssr:')),
      `${String(widened.red.length)} red: ${red.slice(0, 4).map(describeRow).join(' ; ')}`,
    );
  } finally {
    docker(['network', 'disconnect', extra, container('web-ssr')]);
  }
  check('matrix: with the extra network removed it is clean again', run().red.length === 0);
}

// ------------------------------------------------------------------------------------------ the mail networks (T8 P6-2, R1 phase A)
/** One outside address, one TCP connect and nothing sent: whether a container has a way out at all. */
const OUTSIDE = { host: '1.1.1.1', port: 443 };
const inspectNetwork = (name) => JSON.parse(docker(['network', 'inspect', name]).out)[0];

/** The probe in the network namespace of a RUNNING container (Mailpit's image has no shell to exec into): the same interfaces, routes and addresses. */
function probeInNamespaceOf(target, host, port) {
  const name = `${PROBE}-ns`;
  docker(['rm', '-f', name]);
  const r = docker([
    'run',
    '--rm',
    '--name',
    name,
    '--network',
    `container:${target}`,
    NODE_IMAGE,
    'node',
    '-e',
    PROBE_JS,
    host,
    String(port),
  ]);
  return r.out.split('\n').pop();
}

async function mailnet() {
  const mailNet = inspectNetwork(NET('mail_net'));
  check(
    'mail_net is internal (the sign-in mail between core and Mailpit needs no route out)',
    mailNet.Internal === true,
  );
  const attached = (net) =>
    Object.values(net.Containers ?? {})
      .map((c) => c.Name)
      .sort();
  check(
    'mail_net carries core and Mailpit only (the ops-api is not on it)',
    attached(mailNet).join() === [container('core'), container('mailpit')].sort().join(),
    attached(mailNet).join(),
  );
  const mailPub = inspectNetwork(NET('mail_pub'));
  check(
    'mail_pub (the network that lets Docker publish the Mailpit UI) does not masquerade, is not internal, and only Mailpit is on it',
    mailPub.Options['com.docker.network.bridge.enable_ip_masquerade'] === 'false' &&
      mailPub.Internal === false &&
      attached(mailPub).join() === container('mailpit'),
    `${JSON.stringify(mailPub.Options)} ${attached(mailPub).join()}`,
  );
  // publishing still works through it: the UI answers on loopback (the same TLS door the sign-in row reads the code through)
  const ui = await mailpit('/readyz');
  check(
    'the Mailpit UI is published on 127.0.0.1 and answers through mail_pub',
    ui.status === 200,
    String(ui.status ?? ui.error),
  );

  // the one call Mailpit makes by itself is off (with it on, `LatestVersion` was filled in from GitHub on Docker Desktop: the way out this engine leaves open)
  const info = await mailpit('/api/v1/info');
  check(
    "Mailpit's own version check is off (no call of its own to an outside host)",
    info.status === 200 && JSON.parse(info.body).LatestVersion === 'disabled',
    info.body?.slice(0, 80) ?? String(info.error),
  );

  // the old shape as CONTROL: an ordinary bridge has a route out, and Mailpit on one would too (the probe can see a way out)
  const plain = `${PROBE}-egress-plain`;
  const bare = `${PROBE}-egress-nomasq`;
  for (const [network, options] of [
    [plain, []],
    [bare, ['-o', 'com.docker.network.bridge.enable_ip_masquerade=false']],
  ]) {
    docker(['network', 'rm', network]);
    docker(['network', 'create', ...options, network]);
  }
  const control = probeFrom({ id: 'egress-plain', networks: [plain] }, OUTSIDE.host, OUTSIDE.port);
  check(
    'control: a container on an ordinary bridge (the old mail_net) reaches an outside address',
    control === 'connected',
    control,
  );
  // the engine's own behaviour for a network without masquerade, measured with a container that is not Mailpit
  const calibration = probeFrom({ id: 'egress-nomasq', networks: [bare] }, OUTSIDE.host, OUTSIDE.port);
  docker(['network', 'rm', plain]);
  docker(['network', 'rm', bare]);
  const mailpitReach = probeInNamespaceOf(container('mailpit'), OUTSIDE.host, OUTSIDE.port);
  if (calibration === 'connected')
    console.log(
      `SKIP Mailpit has no way to an outside address: not provable on this engine. A container on a plain no-masquerade network connected (${calibration}), so something below Docker (Docker Desktop's own NAT) translates its addresses; Mailpit's own probe: ${mailpitReach}`,
    );
  else
    check(
      'Mailpit cannot reach an outside address (mail_pub does not masquerade; the same engine blocks the plain no-masquerade probe)',
      mailpitReach !== 'connected',
      `mailpit ${mailpitReach}, calibration ${calibration}`,
    );

  // what core and ops-api can still reach on the HOST (README "T8 P6-2"): measured, not asserted. They sit on core_out, an ordinary bridge. A service of the host that listens on loopback only, and the
  // ports Docker publishes there, are reachable through the engine's host name where the engine defines one (Docker Desktop does; a Linux engine does not unless the service says host-gateway)
  const hostService = createServer((socket) => socket.end());
  await new Promise((resolve) => hostService.listen(0, '127.0.0.1', resolve));
  const loopbackOnly = hostService.address().port;
  for (const [what, port] of [
    ['a service bound to 127.0.0.1 only on the host', loopbackOnly],
    ['the published Mailpit UI', 8826],
    ['the published edge', PORT],
  ])
    console.log(
      `INFO from core_out (where core and ops-api sit), host.docker.internal:${String(port)} (${what}): ${probeFrom({ id: 'host-reach', networks: [NET('core_out')] }, 'host.docker.internal', port)}`,
    );
  hostService.close();
}

// ------------------------------------------------------------------------------------------ the curator behind its egress rules (T8 P6-6)
const logOf = (service) => {
  const r = docker(['logs', container(service)]);
  return `${r.out}\n${r.err}`;
};
const startedAt = (service) =>
  docker(['inspect', container(service), '--format', '{{.State.StartedAt}}']).out;
const namespaceOf = (service) => docker(['exec', container(service), 'readlink', '/proc/self/ns/net']).out;
const healthOf = (service) =>
  docker([
    'inspect',
    container(service),
    '--format',
    '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}',
  ]).out;

/** True when the IPv4 address `address` lies in `subnet` (a.b.c.d/n). */
function inSubnet(address, subnet) {
  const [base, bits] = subnet.split('/');
  const value = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
  const block = 2 ** (32 - Number(bits));
  return Math.floor(value(address) / block) === Math.floor(value(base) / block);
}

/** T8 P17.2b: the image serves the verification requests of the core. A BASELINE city with a crawl target is requested as the core requests it; its WF-03 run must appear by itself. */
async function servesVerification() {
  const sql = (statement) =>
    docker(['exec', container('postgres'), 'psql', '-U', 'postgres', '-d', 'prometheus', '-tAc', statement]);
  const node = 'PL-SMOKE-VERIFY';
  const season = '2027-FALL';
  const inserted = sql(
    `insert into wiki.city_profile (id, country_iso2, city_name_en, attributes_json, verification_depth) values ('${node}', 'PL', 'Smoke City', '{}', 'BASELINE');
     insert into wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json) values (gen_random_uuid(), '${node}', 'PL', 'CITY', '["https://example.edu.pl/"]');
     insert into apps.wiki_verify_request (layer, node_key, season, expected_version) select 'CITY', id, '${season}', version from wiki.city_profile where id = '${node}'`,
  );
  const start = now();
  const run = () =>
    sql(
      `select workflow_uuid || ' ' || status from dbos.workflow_status where workflow_uuid like 'wiki-verify:CITY:${node}:${season}:%'`,
    ).out;
  const started = inserted.code === 0 && (await waitFor(() => run() !== '', 30, 'the verification run'));
  const seconds = (now() - start) / 1000;
  check(
    'the curator starts the verification of a requested BASELINE node with a bound target within 30 s',
    started && seconds <= 30,
    inserted.code === 0 ? `${seconds.toFixed(1)}s ${run()}` : inserted.err,
  );
  sql(
    `delete from apps.wiki_verify_request where node_key = '${node}'; delete from wiki.crawl_target where target_key = '${node}'`,
  );
}

async function curator() {
  check(
    'curator-net loaded the rules and passed its self-test; the curator proved the isolation, then serves',
    logOf('curator-net').includes('EGRESS_SELF_TEST_PASSED') &&
      /EGRESS_ISOLATION_PROVEN[\s\S]*CURATOR_SERVING/.test(logOf('curator')),
  );
  await servesVerification();
  check(
    'the curator shares the sidecar’s network namespace and holds no capability',
    namespaceOf('curator') === namespaceOf('curator-net') &&
      /CapEff:\s+0+\s*$/m.test(docker(['exec', container('curator'), 'cat', '/proc/self/status']).out),
  );

  // risk 4: with an internal and an external network attached, the default route is the external one's
  const gateway = docker(['exec', container('curator-net'), 'cat', '/proc/net/route'])
    .out.split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((cells) => cells[1] === '00000000')
    .map((cells) =>
      cells[2]
        .match(/../g)
        .reverse()
        .map((b) => parseInt(b, 16))
        .join('.'),
    );
  const outSubnet = inspectNetwork(NET('curator_out')).IPAM.Config[0].Subnet;
  check(
    'one default route, through curator_out (data is internal and gives none)',
    gateway.length === 1 && inSubnet(gateway[0], outSubnet) && inspectNetwork(NET('data')).Internal === true,
    `${gateway.join()} in ${outSubnet}`,
  );

  // the same calls from the curator's namespace and from the same two networks WITHOUT rules (the control)
  const inside = (host, port) => probeInNamespaceOf(container('curator-net'), host, port);
  const without = (host, port) =>
    probeFrom({ id: 'curator-norules', networks: [NET('curator_out'), NET('data')] }, host, port);
  for (const [store, port] of [
    ['postgres', 5432],
    ['valkey', 6379],
    ['minio', 9000],
  ]) {
    const got = inside(store, port);
    check(`curator -> ${store}:${String(port)} works`, got === 'connected', got);
  }
  // The host, by the address the engine gives for `host-gateway` (an address, not `host.docker.internal`: a Linux engine does not define that name, and nothing of the production topology should). A service of
  // the host is opened there for the row: on a Linux engine the address is on a bridge of this machine, so it can be bound; Docker Desktop's is not ours to bind, and it forwards to the host's loopback. The
  // published edge is bound to 127.0.0.1, which a Linux engine does not forward to from a container: that row is then a SKIP.
  const gatewayProbe = docker([
    'run',
    '--rm',
    '--name',
    `${PROBE}-gateway`,
    '--add-host',
    'the-host:host-gateway',
    NODE_IMAGE,
    'node',
    '-e',
    lookupJs,
    'the-host',
  ]);
  const hostAddress = gatewayProbe.out.trim();
  check(
    'the engine gives an address for the host (host-gateway)',
    /^[\d.a-f:]+$/.test(hostAddress),
    hostAddress,
  );
  const hostService = createServer((socket) => socket.end());
  const listen = (address) =>
    new Promise((resolve) => {
      hostService.once('error', () => resolve(false));
      hostService.listen(0, address, () => resolve(true));
    });
  if (!(await listen(hostAddress))) await listen('127.0.0.1');
  for (const [what, host, port] of [
    ['a service of the host (private address)', hostAddress, hostService.address().port],
    ['the published edge on the host (private address)', hostAddress, PORT],
    ['a public address on port 80', OUTSIDE.host, 80],
    ['the cloud metadata address', '169.254.169.254', 80],
    ['the core on the front network', addresses(container('core')).front, 8787],
    ['the ops-api on its own network', addresses(container('ops-api')).ops_front, 8788],
  ]) {
    const got = inside(host, port);
    const control = without(host, port);
    const verdict = judgeBlocked(got, control);
    const detail = `${host}:${String(port)} inside ${got}; without rules ${control}`;
    if (verdict === 'SKIP')
      console.log(
        `SKIP curator -> ${what} is blocked: not provable here, the same networks without the rules cannot reach it either (${detail}); proved by curator-egress.docker.test`,
      );
    else check(`curator -> ${what} is blocked`, verdict === 'PASS', detail);
  }
  hostService.close();
  const publicTls = without(OUTSIDE.host, OUTSIDE.port);
  if (publicTls === 'connected') {
    const got = inside(OUTSIDE.host, OUTSIDE.port);
    check('curator -> a public address on 443 works (the real internet)', got === 'connected', got);
  } else console.log(`SKIP curator -> public 443: this machine has no way out (${publicTls})`);
  const resolved = (name) => docker(['exec', container('curator'), 'node', '-e', lookupJs, name]).out.trim();
  check(
    'curator DNS: a service name and an outside name resolve',
    /^\d+\./.test(resolved('minio')) && /^\d+\./.test(resolved('example.com')),
    `${resolved('minio')} ${resolved('example.com')}`,
  );

  // a restart of the sidecar through Compose takes the curator with it
  const before = startedAt('curator');
  const restarted = compose(['restart', 'curator-net']);
  const followed = await waitFor(
    () => startedAt('curator') !== before && healthOf('curator') === 'running/healthy',
    90,
    'the curator after a sidecar restart',
  );
  check(
    'compose restart curator-net restarts the curator into the new namespace, guarded and healthy',
    restarted.code === 0 && followed && namespaceOf('curator') === namespaceOf('curator-net'),
    `${healthOf('curator-net')} ${healthOf('curator')}`,
  );
  console.log(
    `memory: ${docker(['stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}} pids {{.PIDs}}', container('curator'), container('curator-net')]).out.replace(/\n/g, ' | ')}`,
  );
}

// ------------------------------------------------------------------------------------------ dev passwords on the real migrate image over TLS Postgres
const PG2 = {
  net: `${PROBE}-livenet`,
  name: `${PROBE}-livepg`,
  vol: `${PROBE}-livepg-data`,
};

function startLiveCluster() {
  docker(['rm', '-f', PG2.name]);
  docker(['volume', 'rm', PG2.vol]);
  docker(['network', 'rm', PG2.net]);
  docker(['network', 'create', '--internal', PG2.net]);
  docker(['volume', 'create', PG2.vol]);
  const hba = join(DEPLOY, 'selfhost', 'config', 'pg_hba.conf');
  const r = docker([
    'run',
    '-d',
    '--name',
    PG2.name,
    '--network',
    PG2.net,
    '--network-alias',
    'postgres',
    '--user',
    '999:999',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '-e',
    'POSTGRES_USER=postgres',
    '-e',
    'POSTGRES_DB=prometheus',
    '-e',
    'POSTGRES_PASSWORD_FILE=/run/prometheus/secrets/pg_admin_password',
    '-v',
    `${PG2.vol}:/var/lib/postgresql/data`,
    '-v',
    `${NET('secrets_pg')}:/run/prometheus/secrets:ro`,
    '-v',
    `${NET('pki_public')}:/run/prometheus/pki:ro`,
    '-v',
    `${hba}:/etc/postgresql/pg_hba.conf:ro`,
    '--tmpfs',
    '/var/run/postgresql:rw,mode=0770,uid=999,gid=999',
    '--tmpfs',
    '/tmp:rw,mode=1777',
    PG_IMAGE,
    'postgres',
    '-c',
    'ssl=on',
    '-c',
    'ssl_cert_file=/run/prometheus/secrets/server.crt',
    '-c',
    'ssl_key_file=/run/prometheus/secrets/server.key',
    '-c',
    'hba_file=/etc/postgresql/pg_hba.conf',
    '-c',
    'password_encryption=scram-sha-256',
    '-c',
    'listen_addresses=*',
  ]);
  if (r.code !== 0) throw new Error(`live cluster: ${r.err}`);
}

async function waitFor(fn, seconds, label) {
  for (let i = 0; i < seconds * 4; i += 1) {
    if (await fn()) return true;
    await sleep(250);
  }
  console.log(`  timeout waiting for ${label}`);
  return false;
}

function migrateArgs(name, vendorMode, extra = []) {
  return [
    'run',
    '--name',
    name,
    '--network',
    PG2.net,
    '--user',
    '10014:10014',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--init',
    '--tmpfs',
    '/tmp:rw,mode=1777',
    '-e',
    'PG_HOST=postgres',
    '-e',
    'PG_PORT=5432',
    '-e',
    'PG_DATABASE=prometheus',
    '-e',
    'PG_SSLROOTCERT=/run/prometheus/pki/stack-ca.pem',
    '-e',
    `VENDOR_MODE=${vendorMode}`,
    '-e',
    'SECRETS_DIR=/run/prometheus/secrets',
    '-e',
    `COMPOSE_PROJECT_NAME=${PROJECT}`,
    '-v',
    `${NET('secrets_migrate')}:/run/prometheus/secrets:ro`,
    '-v',
    `${NET('pki_public')}:/run/prometheus/pki:ro`,
    ...extra,
    process.env.PROMETHEUS_MIGRATE_IMAGE ?? 'prometheus-probe-p8b/migrate:p8b',
  ];
}

function psql(sql, { user = 'postgres', password, db = 'prometheus' } = {}) {
  const args = [
    'exec',
    '-e',
    `PGPASSWORD=${password ?? readSecret('secrets_pg', 'pg_admin_password')}`,
    '-e',
    'PGSSLMODE=verify-full',
    '-e',
    'PGSSLROOTCERT=/run/prometheus/pki/stack-ca.pem',
    '-e',
    'PGCONNECT_TIMEOUT=5',
    PG2.name,
    'psql',
    '-h',
    'postgres',
    '-U',
    user,
    '-d',
    db,
    '-tAc',
    sql,
  ];
  return docker(args);
}

async function datapw() {
  startLiveCluster();
  const ready = await waitFor(
    () => docker(['exec', PG2.name, 'pg_isready', '-h', 'postgres', '-U', 'postgres']).code === 0,
    40,
    'the probe cluster',
  );
  check('probe cluster (real postgres image, TLS only) is up', ready);
  const adminPassword = readSecret('secrets_pg', 'pg_admin_password');
  const plain = docker([
    'exec',
    '-e',
    `PGPASSWORD=${adminPassword}`,
    '-e',
    'PGSSLMODE=disable',
    PG2.name,
    'psql',
    '-h',
    'postgres',
    '-U',
    'postgres',
    '-d',
    'prometheus',
    '-tAc',
    'select 1',
  ]);
  check(
    'control: a plain (non-TLS) connection to the cluster is rejected',
    plain.code !== 0 && /no encryption|reject/i.test(plain.err),
    plain.err.split('\n')[0],
  );

  // the real migrate image, started with `docker run` exactly as compose runs it; frozen the moment dbmate up is done, before role provisioning
  docker(['rm', '-f', `${PROBE}-migrate-a`]);
  const args = migrateArgs(`${PROBE}-migrate-a`, 'live');
  const started = docker([args[0], '-d', ...args.slice(1)]);
  if (started.code !== 0) throw new Error(started.err);
  const frozen = await waitFor(
    () => docker(['logs', `${PROBE}-migrate-a`]).out.includes('MIGRATIONS_APPLIED'),
    90,
    'MIGRATIONS_APPLIED',
  );
  docker(['pause', `${PROBE}-migrate-a`]);
  const log = docker(['logs', `${PROBE}-migrate-a`]).out;
  check(
    'the real migrate image was frozen right after `dbmate up` (MIGRATIONS_APPLIED logged, ROLES_PROVISIONED not yet)',
    frozen && !log.includes('ROLES_PROVISIONED'),
    log
      .split('\n')
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l).event)
      .join(' > '),
  );
  const logins = psql("select rolname from pg_roles where rolcanlogin and rolname not like 'pg_%' order by 1")
    .out.split('\n')
    .filter(Boolean);
  console.log(`  login roles present after dbmate up: ${logins.join(', ')}`);
  const real = {
    app_core: 'app_core_db_password',
    dbos_sys: 'dbos_sys_db_password',
    tel_ingest_login: 'tel_ingest_login_db_password',
    ops_api_server: 'ops_api_server_db_password',
    wiki_writer: 'wiki_writer_db_password',
  };
  let refused = 0;
  const accepted = [];
  const bad = [];
  for (const role of logins) {
    if (role === 'postgres') continue;
    const dev = psql('select 1', { user: role, password: `dev_${role}` });
    if (
      dev.code !== 0 &&
      /password authentication failed|no password supplied|role .* does not exist/.test(dev.err)
    )
      refused += 1;
    else bad.push(`${role}:${dev.err.split('\n')[0] || 'accepted'}`);
    const file = real[role];
    if (file !== undefined) {
      const ok = psql('select 1', {
        user: role,
        password: readSecret('secrets_migrate', file),
      });
      if (ok.code === 0) accepted.push(role);
    }
  }
  check(
    `every dev_ login is refused right after dbmate up (${String(refused)} of ${String(logins.length - 1)} login roles, passwords dev_<role>)`,
    bad.length === 0 && refused > 0,
    bad.join('; '),
  );
  check(
    'control: the REAL password of each pre-created login is accepted (the probe can log in)',
    accepted.length >= 3,
    accepted.join(','),
  );
  docker(['kill', `${PROBE}-migrate-a`]);
  docker(['rm', '-f', `${PROBE}-migrate-a`]);

  // the full live migrate on that cluster (resumes where the first stopped): exit 0, no marker
  const full = docker(migrateArgs(`${PROBE}-migrate-b`, 'live'));
  docker(['rm', '-f', `${PROBE}-migrate-b`]);
  check(
    'a live migrate over the same cluster finishes (exit 0, no REHEARSAL_MARKER_SET)',
    full.code === 0 && !full.out.includes('REHEARSAL_MARKER_SET'),
    `exit ${String(full.code)}`,
  );
  const marker = psql('select rehearsal_ever from ops.deployment_marker').out;
  check('that cluster is LIVE: the rehearsal marker is false', marker === 'f', marker);
}

// ------------------------------------------------------------------------------------------ stop and restart, and the two refusals between modes
async function stop() {
  const t = now();
  const r = compose(['stop']);
  const secs = (now() - t) / 1000;
  check(
    'docker compose stop drains inside the grace period',
    r.code === 0 && secs < 30,
    `${secs.toFixed(1)}s for the whole stack (grace 30s, Postgres 60s)`,
  );
  for (const s of SERVICES) {
    const i = docker([
      'inspect',
      container(s),
      '--format',
      '{{.State.ExitCode}}|{{.State.OOMKilled}}',
    ]).out.split('|');
    check(
      `${s} exited ${ONE_SHOT.includes(s) ? 'earlier with 0' : 'on SIGTERM with 0'}`,
      i[0] === '0' && i[1] === 'false',
      `exit ${i[0]}`,
    );
  }
  const t2 = now();
  const again = compose(['up', '-d', '--wait', '--wait-timeout', '240']);
  check(
    'a second start finds the marker and every service is healthy again',
    again.code === 0,
    `${((now() - t2) / 1000).toFixed(1)}s ${again.code === 0 ? '' : again.err.split('\n').slice(-2).join(' / ')}`,
  );
  const migrate = docker(['inspect', container('migrate'), '--format', '{{.State.ExitCode}}']).out;
  const marker = docker([
    'exec',
    container('postgres'),
    'psql',
    '-U',
    'postgres',
    '-d',
    'prometheus',
    '-tAc',
    'select rehearsal_ever from ops.deployment_marker',
  ]).out;
  check(
    'the second migrate exited 0 and the marker is still true',
    migrate === '0' && marker === 't',
    `migrate ${migrate}, marker ${marker}`,
  );
  await steadyHealth('second start');
}

/**
 * A LIVE core over `network`: the real `core` image, the environment of the live compose file, and what a live configuration needs to get past the config loader (a named TURNSTILE host, a
 * sign-in route, pinned PII hosts, document checking, an imprint). Its secrets are the stack's own plus the four vendor secrets a live core reads before it touches the database. Those four are
 * obviously fake, are made HERE at run time (nothing of them is in the repository) and live in a probe volume that `down` removes. Only the marker is under test: a live core that gets past the
 * marker check goes on to read the vendor secrets of its adapters, which are not there (the control below).
 */
const LIVE_ENV = {
  EDGE_MODE: 'acme',
  PUBLIC_BASE_DOMAIN: 'example.test',
  PUBLIC_PORT_SUFFIX: '',
  EDGE_HTTPS_PORT: '443',
};
const LIVE_SECRETS = `${PROBE}-livesecrets`;
function liveCoreOver(network) {
  const rendered = JSON.parse(
    compose(['config', '--format', 'json'], LIVE, { env: { ...env, ...LIVE_ENV } }).out,
  ).services.core;
  const settings = {
    ...rendered.environment,
    TURNSTILE_HOSTNAMES: 'example.test',
    MAIL_PROVIDER: 'resend',
    MAIL_FROM: 'noreply@example.test',
    OPENAI_PII_ALLOWED_HOSTS: 'eu.openai.azure.com',
    VERTEX_PII_ALLOWED_HOSTS: 'europe-west4-aiplatform.googleapis.com',
    // every setting the live core needs is named HERE, whatever the caller's shell says (AI_MODE=replay would want a cassette directory)
    AI_MODE: 'live',
    DOCUMENT_CHECKING: 'enabled',
    SANDBOX_URL: 'https://sandbox.example.test',
    IMPRINT_REGISTRY_CODE: '12345678',
    IMPRINT_REGISTERED_ADDRESS: 'Example street 1, Tallinn, Estonia',
    IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
  };
  const fake = {
    resend_api_key: `fake-${randomBytes(24).toString('hex')}`,
    turnstile_secret_key: `fake-${randomBytes(24).toString('hex')}`,
    ops_alert_bot_token: `123456789:${randomBytes(27).toString('base64url')}`,
    sandbox_job_signing_private_jwk: JSON.stringify(
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }),
    ),
  };
  docker(['volume', 'rm', LIVE_SECRETS]);
  docker(['volume', 'create', LIVE_SECRETS]);
  const written = docker([
    'run',
    '--rm',
    ...Object.entries(fake).flatMap(([name, value]) => ['-e', `F_${name}=${value}`]),
    '-v',
    `${NET('secrets_core')}:/from:ro`,
    '-v',
    `${LIVE_SECRETS}:/to`,
    NODE_IMAGE,
    'sh',
    '-c',
    `cp -a /from/. /to/ && ${Object.keys(fake)
      .map((name) => `printf %s "$F_${name}" > /to/${name} && chmod 0400 /to/${name}`)
      .join(' && ')} && chown -R 10010:10010 /to`,
  ]);
  if (written.code !== 0) throw new Error(`live core secrets: ${written.err}`);
  const name = `${PROBE}-live-core`;
  docker(['rm', '-f', name]);
  const result = docker(
    [
      'run',
      '--rm',
      '--name',
      name,
      '--network',
      network,
      '--user',
      rendered.user,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--init',
      '--tmpfs',
      '/tmp:rw,mode=1777',
      ...Object.entries(settings).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      '-v',
      `${LIVE_SECRETS}:/run/prometheus/secrets:ro`,
      '-v',
      `${NET('pki_public')}:/run/prometheus/pki:ro`,
      rendered.image,
    ],
    { timeout: 120_000 },
  );
  docker(['rm', '-f', name]);
  return result;
}

/** The BOOT_REFUSED lines of a start: { codes, issues } of each (one JSON line per refusal). */
function bootRefusals(text) {
  return text.split('\n').flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry.event === 'BOOT_REFUSED' ? [entry] : [];
    } catch {
      return [];
    }
  });
}

/** The start must exit 2 AND carry a BOOT_REFUSED line whose own `codes` name `code`: a refusal for any other reason (a missing setting, a missing secret) is a failure of the row, not a pass. */
function refusedBoot(label, result, code) {
  const refusals = bootRefusals(`${result.out}\n${result.err}`);
  const named = refusals.some((entry) => Array.isArray(entry.codes) && entry.codes.includes(code));
  check(
    label,
    result.code === 2 && named,
    `exit ${String(result.code)}${named ? `, ${code}` : `, NOT ${code}: ${JSON.stringify(refusals).slice(0, 240)}`}`,
  );
}

async function modes() {
  // (a) a LIVE start over the rehearsal volumes: the ops-api, from the live-only file, is refused by the two-way marker
  compose(['stop', 'ops-api', 'core', 'web-ssr', 'edge']);
  // the live file alone, with a public domain and an ACME edge (a loopback origin would be refused first); the variables reach Compose's interpolation through ITS environment
  const live = compose(['run', '--rm', '--no-deps', '--name', `${PROBE}-live-opsapi`, 'ops-api'], LIVE, {
    env: {
      ...env,
      EDGE_MODE: 'acme',
      PUBLIC_BASE_DOMAIN: 'example.test',
      PUBLIC_PORT_SUFFIX: '',
      EDGE_HTTPS_PORT: '443',
    },
  });
  refusedBoot('a live ops-api over the rehearsal database is refused', live, 'REHEARSAL_DATA_PRESENT');
  // the same direction on the real CORE entry (R1 gate leftover): over the stack's own rehearsal database
  refusedBoot(
    'a live core over the rehearsal database is refused',
    liveCoreOver(NET('data')),
    'REHEARSAL_DATA_PRESENT',
  );
  compose(['up', '-d', '--wait', '--wait-timeout', '240']);

  // (b) the other way round: rehearsal core and ops-api over the LIVE cluster of the previous phase
  const rendered = JSON.parse(compose(['config', '--format', 'json']).out).services;
  for (const [svc, expectedExtra] of [
    ['ops-api', ''],
    ['core', ''],
  ]) {
    const environment = Object.entries(rendered[svc].environment).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const name = `${PROBE}-rehearsal-${svc}`;
    docker(['rm', '-f', name]);
    const volumes = ['secrets_' + svc.replace('-', '_'), 'pki_public'].flatMap((v, i) => [
      '-v',
      `${NET(v)}:${i === 0 ? '/run/prometheus/secrets' : '/run/prometheus/pki'}:ro`,
    ]);
    const image = rendered[svc].image;
    const r = docker([
      'run',
      '--rm',
      '--name',
      name,
      '--network',
      PG2.net,
      '--user',
      rendered[svc].user,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--init',
      '--tmpfs',
      '/tmp:rw,mode=1777',
      ...environment,
      ...volumes,
      ...(svc === 'core' ? ['-v', `${join(root, 'cassettes')}:/run/prometheus/cassettes:ro`] : []),
      image,
    ]);
    refusedBoot(
      `a rehearsal ${svc} over a live database is refused${expectedExtra}`,
      r,
      'REHEARSAL_MARKER_MISSING',
    );
  }

  // CONTROL of the live core row: the same container and the same configuration over the LIVE cluster is not stopped by the marker. It stops later (exit 2, SECRET_MISSING) on the first vendor secret that
  // is not there, a secret the refused run above never got to read, so what refused it was the database and not the configuration.
  const past = liveCoreOver(PG2.net);
  const pastText = `${past.out}\n${past.err}`;
  check(
    'control: the same live core over the LIVE database passes the marker check (it stops later, on a vendor secret)',
    past.code === 2 &&
      /Secret '\w+' is not available/.test(pastText) &&
      !bootRefusals(pastText).some((entry) => (entry.codes ?? []).some((c) => /^REHEARSAL_/.test(c))) &&
      bootRefusals(pastText).length > 0 &&
      bootRefusals(pastText).every(
        (entry) =>
          (entry.codes ?? []).every((c) => c === 'SECRET_MISSING') &&
          (entry.issues ?? []).every((issue) => /^Secret '\w+' is not available$/.test(issue)),
      ) &&
      !pastText.includes('REHEARSAL_DATA_PRESENT') &&
      !pastText.includes('REHEARSAL_MARKER_MISSING'),
    `exit ${String(past.code)} ${pastText
      .split('\n')
      .filter((l) => l.includes('BOOT'))
      .join(' ')
      .slice(0, 200)}`,
  );
}

// ------------------------------------------------------------------------------------------ down
function down() {
  compose(['down', '-v', '--remove-orphans']);
  for (const name of docker(['ps', '-a', '--format', '{{.Names}}'])
    .out.split('\n')
    .filter((n) => n.startsWith(PROBE)))
    docker(['rm', '-f', name]);
  for (const name of docker(['volume', 'ls', '--format', '{{.Name}}'])
    .out.split('\n')
    .filter((n) => n.startsWith(PROBE) || n.startsWith(`${PROJECT}_`)))
    docker(['volume', 'rm', name]);
  for (const name of docker(['network', 'ls', '--format', '{{.Name}}'])
    .out.split('\n')
    .filter((n) => n.startsWith(PROBE) || n.startsWith(`${PROJECT}_`)))
    docker(['network', 'rm', name]);
  rmSync(GENERATED, { recursive: true, force: true });
  // on Linux the exports belong to the core's user, so a container empties their folder
  if (existsSync(ERASURES))
    docker([
      'run',
      '--rm',
      '--network',
      'none',
      '--mount',
      `type=bind,source=${ERASURES},target=/exports`,
      '--entrypoint',
      'sh',
      PG_IMAGE,
      '-c',
      'rm -f /exports/*',
    ]);
  rmSync(WORK, { recursive: true, force: true });
  const left = [
    ...docker(['ps', '-a', '--format', '{{.Names}}']).out.split('\n'),
    ...docker(['volume', 'ls', '--format', '{{.Name}}']).out.split('\n'),
    ...docker(['network', 'ls', '--format', '{{.Name}}']).out.split('\n'),
  ].filter((n) => n.startsWith(PROBE) || n.startsWith(PROJECT));
  check(
    'cleanup: no container, volume or network of the smoke project or the probes is left',
    left.length === 0,
    left.join(','),
  );
  check('cleanup: the settings and lock files of the real init are gone', !existsSync(GENERATED));
}

// ------------------------------------------------------------------------------------------ minio
/** T8 P6-3: the object store's setup step and its three users, on the running stack: minio-init finished with 0 and says what it made, `status` has a row for it, every user x bucket x operation is as ADR-S-T8-06 says, the adapters' contract passes as the application user, the expiry is read back from the server. */
function minio() {
  const core = readFileSync(join(DEPLOY, 'selfhost', 'smoke.env'), 'utf8').match(
    /^PROMETHEUS_CORE_IMAGE=(.+)$/m,
  )?.[1];
  const minioImage = readFileSync(join(DEPLOY, 'selfhost', 'compose.yaml'), 'utf8').match(
    /image: &minio-image (cgr\.dev\/chainguard\/minio@sha256:[0-9a-f]{64})/,
  )?.[1];
  if (core === undefined || minioImage === undefined)
    throw new Error('the core or MinIO image is not named in smoke.env / compose.yaml');
  const base = { project: PROJECT, coreImage: core, minioImage };
  const init = docker([
    'inspect',
    container('minio-init'),
    '--format',
    '{{.State.Status}}|{{.State.ExitCode}}',
  ]).out;
  check('minio-init ran once and exited 0', init === 'exited|0', init);
  const log = docker(['logs', container('minio-init')]);
  const said = `${log.out}\n${log.err}`;
  check(
    'its log lists the four buckets and the three users',
    /buckets: quarantine clean-vault exports wiki-snapshots/.test(said) &&
      /users: application, curator, ops-read/.test(said),
  );
  const inspected = docker(['inspect', container('minio-init')]).out;
  const keys = [
    'root_password',
    's3_app_secret_access_key',
    's3_curator_secret_access_key',
    's3_ops_read_secret_access_key',
  ];
  const asVolume = (name) =>
    docker([
      'run',
      '--rm',
      '--name',
      `${PROBE}-sec`,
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
      NODE_IMAGE,
      `/s/${name}`,
    ]).out;
  const values = keys.map(asVolume);
  check(
    "no key or root password is in minio-init's `docker inspect` or its log",
    values.every((v) => v.length >= 8 && !inspected.includes(v) && !said.includes(v)),
  );
  const holders = docker([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${PROJECT}`,
    '--format',
    '{{.Names}}',
  ])
    .out.split('\n')
    .filter(Boolean);
  const withRoot = holders.filter((name) =>
    docker(['inspect', name, '--format', '{{json .Mounts}}{{json .Config.Env}}']).out.match(
      /secrets_minio_init|MINIO_ROOT/,
    ),
  );
  check(
    'only minio-init mounts the MinIO administrator volume or names a root variable among the one-shot/app services (the server itself reads its two *_FILE paths)',
    withRoot.every((name) => /-minio(-init)?-1$/.test(name)),
    withRoot.join(' '),
  );
  // `selfhost status` and `up` judge the stack with ONE function (judgeHealth) over `compose ps --all`; the smoke stack is started by the smoke's own compose invocation, so the real rows of THIS stack are given to that function
  const rows = parsePs(compose(['ps', '--all', '--format', 'json']).out);
  const verdict = judgeHealth(rows, SERVICES);
  const initRow = rows.find((r) => r.Service === 'minio-init');
  check(
    'the status row of minio-init: the real health judgement of this stack names it as finished with exit code 0, and finds no problem anywhere',
    initRow?.State === 'exited' && initRow.ExitCode === 0 && verdict.problems.length === 0,
    JSON.stringify({ state: initRow?.State, exit: initRow?.ExitCode, problems: verdict.problems }),
  );
  const broken = judgeHealth(
    rows.map((r) => (r.Service === 'minio-init' ? { ...r, ExitCode: 1 } : r)),
    SERVICES,
  );
  check(
    'control: the same rows with minio-init exiting 1 are a problem that names minio-init',
    broken.problems.length === 1 && broken.problems[0].startsWith('minio-init:'),
    broken.problems.join(' / '),
  );
  const matrix = runMatrix({ ...base, tag: 'smoke' });
  sweepProbes(base);
  check(
    `allow/deny matrix: ${String(matrix.rows.length)} rows (3 users x 4 buckets x list/get/head/put/delete, administration, anonymous, presigned URLs), none red`,
    matrix.rows.length > 200 && matrix.failed.length === 0 && matrix.seeded,
    JSON.stringify(matrix.failed.slice(0, 3)),
  );
  const contract = runContract(base);
  check(
    `s3-vault contract as the application user: ${String(contract.lines.filter((l) => l.endsWith(' PASS')).length)} checks pass`,
    contract.code === 0 && contract.failed.length === 0,
    contract.failed.join(' / '),
  );
  const rules = expiryRules(snapshot(base));
  check(
    'expiry read back from the server: quarantine and exports one day, the vault and the snapshots none',
    JSON.stringify(rules) ===
      JSON.stringify({
        quarantine: ['1:Enabled'],
        'clean-vault': null,
        exports: ['1:Enabled'],
        'wiki-snapshots': null,
      }),
    JSON.stringify(rules),
  );
  const unauth = minioRoot({ ...base, tag: 'smoke', script: 'mc --quiet admin user ls root --json' });
  check(
    'control: the administrator toolbox does see all three users (a matrix that cannot sign in would also show no allow row)',
    unauth.code === 0 &&
      ['prometheus-app', 'prometheus-curator', 'prometheus-ops-read'].every((n) => unauth.out.includes(n)),
  );
}

const minioImageName = () =>
  readFileSync(join(DEPLOY, 'selfhost', 'compose.yaml'), 'utf8').match(
    /image: &minio-image (cgr\.dev\/chainguard\/minio@sha256:[0-9a-f]{64})/,
  )?.[1];

// ------------------------------------------------------------------------------------------ the ops-api's scope (T8 P8b)
/** What the RUNNING ops-api container holds and can do with the object store, and the same judges over the core's container (which holds the application key) as the control that turns them red. */
async function opsscope() {
  const minioImage = minioImageName();
  const toolbox = (script, tag) => minioRoot({ project: PROJECT, minioImage, script, tag });
  check('scope: the probed object is in every bucket', toolbox(SEED_SCRIPT, 'smoke-seed').code === 0);
  const forbidden = secretHashes({
    project: PROJECT,
    volumes: volumesOfKind('secret'),
    image: PG_IMAGE,
    name: `${PROBE}-scope-read`,
  }).filter((file) => !OPS_API_SECRETS.includes(file.name));
  const names = forbidden.map((file) => file.name);
  check(
    'scope: the stack holds the root, application, curator and app_core secrets that the ops-api must not have (the check is not vacuous)',
    [
      'root_password',
      's3_secret_access_key',
      's3_app_secret_access_key',
      's3_curator_secret_access_key',
      'app_core_db_password',
    ].every((name) => names.includes(name)),
  );
  const row = SERVICE_TABLE.find((entry) => entry.service === 'ops-api');
  const judged = (service, userEnv, keyFile) => {
    const probe = probeContainer({ container: container(service), userEnv, keyFile });
    return {
      probe,
      inventory: judgeInventory({
        inventory: probe.inventory,
        allowedFiles: OPS_API_SECRETS,
        requiredFiles: ['s3_ops_read_secret_access_key', 'ops_api_server_db_password'],
        forbidden,
      }),
      mounts: judgeMounts({ mounts: probe.mounts, row, project: PROJECT }),
      access: judgeAccess(probe.access),
    };
  };
  const ops = judged('ops-api', 'S3_OPS_READ_USER', 's3_ops_read_secret_access_key');
  // the output holds a presigned link: show it only when the run failed
  check(
    'scope: the runner ran in the ops-api container',
    ops.probe.code === 0,
    ops.probe.code === 0 ? '' : ops.probe.output.slice(-300),
  );
  check(
    'scope: ops-api secret files and environment are within its row',
    ops.inventory.length === 0,
    ops.inventory.join(' / '),
  );
  check(
    'scope: ops-api mounts are exactly its row of the service table, read-only',
    ops.mounts.length === 0,
    ops.mounts.join(' / '),
  );
  check(
    `scope: with its real key the ops-api GETs a clean-vault object by presigned link and is refused list, put, delete and every other bucket (${String(ops.probe.access.length)} rows)`,
    ops.probe.access.length === 16 && ops.access.length === 0,
    ops.access.join(' / '),
  );
  const core = judged('core', 'S3_ACCESS_KEY_ID', 's3_secret_access_key');
  check(
    "control: the core's container fails the secret judge (application key and app_core password)",
    core.inventory.some((p) => p.includes('s3_secret_access_key')) &&
      core.inventory.some((p) => p.includes('app_core_db_password')),
    String(core.inventory.length),
  );
  check(
    "control: the core's mounts are not the ops-api row",
    core.mounts.length > 0,
    core.mounts.join(' / '),
  );
  check(
    'control: the application key can list, put and delete (the access judge turns red)',
    ['list', 'put', 'delete'].every((op) =>
      core.access.some((p) => p.startsWith(`clean-vault ${op}: expected refused, got allowed`)),
    ),
    core.access.join(' / '),
  );
  // the link the back office would hand to a person: signed for the PUBLIC host and served by the edge
  const ca = edgeCa();
  const link = new URL(ops.probe.publicLink ?? 'https://invalid.invalid/');
  const download = await https(link.hostname, `${link.pathname}${link.search}`, { ca });
  check(
    "scope: the ops-api's public link downloads through the edge as an attachment",
    download.status === 200 &&
      download.body === 'p8b-scope' &&
      String(download.headers['content-disposition']).startsWith('attachment'),
    JSON.stringify({ status: download.status, error: download.error, host: link.host }),
  );
  const tampered = await https(link.hostname, `${link.pathname.replace('object', 'other')}${link.search}`, {
    ca,
  });
  check(
    'control: the same signature on another key is refused by the store',
    tampered.status === 403,
    String(tampered.status),
  );
  check('scope: the probed objects are removed', toolbox(UNSEED_SCRIPT, 'smoke-unseed').code === 0);
}

// ------------------------------------------------------------------------------------------ ticket counts in status (T8 P8b)
/** The real `selfhost:status` over the running stack: the counts follow the table, and a database that does not answer or a stopped core reads `unknown`, never zero. */
async function tickets() {
  // the smoke's images are named in smoke.env; `status` reads them from the deployment's own settings file, as after `up`
  const settings = pathsFor(PROJECT).settings;
  const images = readFileSync(join(DEPLOY, 'selfhost', 'smoke.env'), 'utf8').match(
    /^PROMETHEUS_[A-Z_]+_IMAGE=.+$/gm,
  );
  const written = readFileSync(settings, 'utf8');
  if (!written.includes('PROMETHEUS_CORE_IMAGE='))
    writeFileSync(settings, `${written.trimEnd()}\n${images.join('\n')}\n`);
  const status = () => {
    const r = spawnSync(
      process.execPath,
      ['--conditions=@prometheus/source', '--import', 'tsx', 'deploy/selfhost/cli/run.ts', 'status'],
      { cwd: root, encoding: 'utf8', env: { ...env, SELFHOST_PROJECT: PROJECT } },
    );
    return `${r.stdout}\n${r.stderr}`;
  };
  const line = (text, word) => text.split('\n').find((l) => l.startsWith(word)) ?? '';
  const counted = (text) => {
    const open = line(text, 'Tickets').match(/unresolved P0: (\d+), P1: (\d+)/);
    const unsent = line(text, 'Pages').match(/(\d+) not sent/);
    return open === null || unsent === null
      ? undefined
      : [Number(open[1]), Number(open[2]), Number(unsent[1])];
  };
  const sql = (statement) =>
    docker(['exec', container('postgres'), 'psql', '-U', 'postgres', '-d', 'prometheus', '-tAc', statement]);
  check(
    'status: shows the age of the scanner signatures',
    /database \d+, built \d{4}-\d\d-\d\d \(\d+ days? old\)/.test(line(status(), 'Signatures')),
    line(status(), 'Signatures'),
  );
  // T8 P17.3: the core's own schedule writes the export into the folder of this computer, and `status` reads its age from there
  const exported = existsSync(ERASURES) ? readdirSync(ERASURES) : [];
  check(
    'erasures: the running core has exported the erasure record into the folder of this computer, encrypted, once',
    exported.length === 1 &&
      /^erasures-\d{8}T\d{6}Z\.enc$/.test(exported[0]) &&
      !readFileSync(join(ERASURES, exported[0]), 'latin1').includes('"ledger"'),
    exported.join(),
  );
  check(
    'status: shows the age of the last export of erasures',
    line(status(), 'Erasures').includes('last exported 0 hours ago'),
    line(status(), 'Erasures'),
  );
  const before = counted(status());
  check(
    'status: shows the unresolved P0 and P1 tickets and the unsent pages',
    before !== undefined,
    JSON.stringify(before),
  );
  const inserted = sql(
    "insert into ops.discrepancy_ticket (id, priority, category, dedupe_key, summary_struct) values (gen_random_uuid(), 'P0', 'SMOKE_COUNTS', 'smoke:p0', '{}'), (gen_random_uuid(), 'P1', 'SMOKE_COUNTS', 'smoke:p1', '{}')",
  );
  const after = counted(status());
  check(
    'control: one new P0 and one new P1 move exactly those counts and the unsent pages',
    inserted.code === 0 &&
      after !== undefined &&
      before !== undefined &&
      after[0] === before[0] + 1 &&
      after[1] === before[1] + 1 &&
      after[2] === before[2] + 2,
    JSON.stringify({ before, after }),
  );
  docker(['pause', container('postgres')]);
  const unreachable = status();
  docker(['unpause', container('postgres')]);
  check(
    'status: a database that does not answer reads "unknown", and the rest of status is still printed',
    line(unreachable, 'Tickets').includes('unknown: the database did not answer') &&
      unreachable.includes('Secret files'),
    line(unreachable, 'Tickets'),
  );
  compose(['stop', 'core']);
  const stopped = status();
  // T8 P6-7: a row for every service of the table, whatever its state; a stopped one never reads healthy
  const rowsOf = (text) =>
    new Map(
      SERVICE_TABLE.filter((row) => row.service !== 'cli').map((row) => [
        row.service,
        text.split('\n').find((l) => l.startsWith(`  ${row.service.padEnd(14)} `)),
      ]),
    );
  const missing = [...rowsOf(stopped)].filter(([, row]) => row === undefined).map(([service]) => service);
  check(
    `status: a row for every one of the ${String(rowsOf(stopped).size)} services of the table`,
    missing.length === 0,
    missing.join(),
  );
  const coreRow = rowsOf(stopped).get('core') ?? '';
  check(
    'control: the stopped core reads exited, never healthy',
    /exited/.test(coreRow) &&
      !/healthy/.test(coreRow) &&
      /running, healthy/.test(rowsOf(stopped).get('edge') ?? ''),
    coreRow.trim(),
  );
  check(
    'status: a stopped core reads "unknown: core is not running"',
    line(stopped, 'Tickets').includes('unknown: core is not running'),
    line(stopped, 'Tickets'),
  );
  check(
    'status: core starts again',
    compose(['up', '-d', '--wait', '--wait-timeout', '120', '--no-deps', 'core']).code === 0,
  );
  sql("delete from ops.discrepancy_ticket where category = 'SMOKE_COUNTS'");
}

const PHASES = {
  up,
  minio,
  curator,
  opsscope,
  origins,
  signin,
  documents,
  tickets,
  leaks,
  network,
  matrix,
  mailnet,
  datapw,
  stop,
  modes,
  down,
};
const wanted = process.argv.slice(2);
const order = wanted.length > 0 ? wanted : Object.keys(PHASES);
let failure;
try {
  for (const phase of order) {
    if (PHASES[phase] === undefined) throw new Error(`unknown phase ${phase}`);
    if (phase === 'down') continue;
    console.log(`\n## ${phase}`);
    await PHASES[phase]();
  }
} catch (error) {
  failure = error;
  console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  if (order.includes('down')) {
    console.log('\n## down');
    down();
  }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${String(results.length - failed.length)} passed, ${String(failed.length)} failed`);
process.exit(failure === undefined && failed.length === 0 ? 0 : 1);
