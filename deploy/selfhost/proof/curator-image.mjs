// T8 P6-5: the proofs of the wiki-curator image and its production boot, against real Postgres, Valkey and MinIO of a SCRATCH project (made by the real `selfhost init`, never `prometheus-selfhost`):
//   node --conditions=@prometheus/source --import tsx deploy/selfhost/proof/curator-image.mjs
// The image is proved on its own here (the compose service and its wiring are proved by the smoke): it runs with `docker run` inside the namespace of a `curator-net` sidecar on the scratch project's data
// network (the production entry refuses any other namespace, T8 P6-6), with its own probe secrets volume filled from the init volumes. Every object it
// creates is named `prometheus-probe-p65-*` and removed by exact name at the end (also after a failure).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCE_HASH_LABEL, sourceHash } from '../cli/source-hash.ts';
import { runScratch } from './scratch-cli.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const DEPLOY = join(root, 'deploy');
const PROJECT = 'prometheus-probe-p65-cur';
const PREFIX = 'prometheus-probe-p65';
const IMAGE = `${PREFIX}-curator:proof`;
const MIGRATE_IMAGE = `${PREFIX}-migrate:proof`;
const PLANTED_IMAGE = `${PREFIX}-curator:planted`;
const CURATOR = `${PREFIX}-curator`;
const SIDECAR = `${PREFIX}-curator-net`;
const SIDECAR_IMAGE = `${PREFIX}-curator-net:proof`;
const WORK = join(tmpdir(), `${PREFIX}-work`);
const GOOD = `${PREFIX}-secrets`;
const NETWORK = `${PROJECT}_data`;
const PKI = `${PROJECT}_pki_public`;
const HELPER_IMAGE = 'node:24-alpine';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ` | ${detail}`}`);
  return ok;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const oneLine = (text) => text.replace(/\s+/g, ' ').trim().slice(0, 400);

/** The caller's environment MINUS everything the Compose files and smoke.env read, then the overrides of this scratch stack. */
function composeEnvironment() {
  const read = (file) => readFileSync(join(DEPLOY, file), 'utf8');
  const names = new Set();
  for (const file of ['selfhost/compose.yaml', 'selfhost/compose.rehearsal.yaml'])
    for (const m of read(file).matchAll(/\$\{([A-Z0-9_]+)/g)) names.add(m[1]);
  for (const m of read('selfhost/smoke.env').matchAll(/^([A-Z0-9_]+)=/gm)) names.add(m[1]);
  const kept = {};
  for (const [key, value] of Object.entries(process.env))
    if (!names.has(key) && !key.startsWith('COMPOSE_')) kept[key] = value;
  return {
    ...kept,
    MSYS_NO_PATHCONV: '1',
    SELFHOST_DATA_SUBNET: '172.29.151.0/24',
    SELFHOST_POSTGRES_ADDRESS: '172.29.151.2',
    SELFHOST_VALKEY_ADDRESS: '172.29.151.3',
    SELFHOST_MINIO_ADDRESS: '172.29.151.4',
    SELFHOST_FRONT_SUBNET: '172.29.152.0/24',
    SELFHOST_CORE_ADDRESS: '172.29.152.10',
    SELFHOST_WEB_SSR_ADDRESS: '172.29.152.11',
    SELFHOST_OPS_FRONT_SUBNET: '172.29.153.0/24',
    SELFHOST_OPS_API_ADDRESS: '172.29.153.10',
    PROMETHEUS_MIGRATE_IMAGE: MIGRATE_IMAGE,
  };
}
const env = composeEnvironment();

function docker(args, options = {}) {
  const r = spawnSync('docker', args, {
    encoding: 'utf8',
    env,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}
function must(args, options) {
  const r = docker(args, options);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(' ')}: ${oneLine(r.err || r.out)}`);
  return r.out.trim();
}
const compose = (args) =>
  docker(
    [
      'compose',
      '-p',
      PROJECT,
      '-f',
      'selfhost/compose.yaml',
      '-f',
      'selfhost/compose.rehearsal.yaml',
      '--env-file',
      'selfhost/smoke.env',
      ...args,
    ],
    { cwd: DEPLOY },
  );

/** A network-less root helper over mounted volumes (writes the probe secrets; no value is ever printed). */
function helper(mounts, script) {
  return must([
    'run',
    '--rm',
    '--name',
    `${PREFIX}-helper`,
    '--network',
    'none',
    ...mounts.flatMap((m) => ['-v', m]),
    '--entrypoint',
    'sh',
    HELPER_IMAGE,
    '-ec',
    script,
  ]);
}

/** One probe secrets volume: the curator's five files, owned by uid 10012, mode 0400. `spoil` names a file that gets a wrong value instead. */
function secretsVolume(name, spoil) {
  must(['volume', 'create', name]);
  helper(
    [
      `${PROJECT}_secrets_migrate:/from/migrate:ro`,
      `${PROJECT}_secrets_core:/from/core:ro`,
      `${PROJECT}_secrets_minio_init:/from/minio:ro`,
      `${name}:/to`,
    ],
    [
      'cp /from/migrate/wiki_writer_db_password /from/core/valkey_password /from/minio/s3_curator_secret_access_key /to/',
      // model keys the live configuration wants to be present; no model is ever called by these proofs
      `for k in openai_api_key gemini_api_key; do node -e "process.stdout.write('probe-'+require('crypto').randomBytes(24).toString('base64url'))" > /to/$k; done`,
      ...(spoil === undefined
        ? []
        : [
            `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" > /to/${spoil}`,
          ]),
      'chown -R 10012:10012 /to && chmod 0400 /to/* && chmod 0500 /to',
    ].join(' && '),
  );
}

const CURATOR_ENV = {
  INFRA_PROFILE: 'self-hosted',
  VENDOR_MODE: 'rehearsal',
  EDGE_MODE: 'localhost',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
  PG_HOST: 'postgres',
  PG_PORT: '5432',
  PG_DATABASE: 'prometheus',
  PG_SSLMODE: 'verify-full',
  PG_SSLROOTCERT: '/run/prometheus/pki/stack-ca.pem',
  SECRETS_DIR: '/run/prometheus/secrets',
  VALKEY_URL: 'rediss://valkey:6379',
  VALKEY_CA_PATH: '/run/prometheus/pki/stack-ca.pem',
  S3_ENDPOINT: 'https://minio:9000',
  S3_ACCESS_KEY_ID: 'prometheus-curator',
  S3_CA_PATH: '/run/prometheus/pki/stack-ca.pem',
  AI_MODE: 'replay',
  AI_CASSETTE_DIR: '/run/prometheus/cassettes',
};

/** The hardening P6-6 should give the service: read-only root, a tmpfs /tmp, no capability, no new privilege, an init for the browser's children. */
const HARDENING = [
  '--init',
  '--read-only',
  '--tmpfs',
  '/tmp:rw,mode=1777',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
];

function curatorArguments({ secrets = GOOD, overrides = {}, extraMounts = [] } = {}) {
  return [
    ...HARDENING,
    '--network',
    `container:${SIDECAR}`,
    ...Object.entries({ ...CURATOR_ENV, ...overrides }).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-v',
    `${secrets}:/run/prometheus/secrets:ro`,
    '-v',
    `${PKI}:/run/prometheus/pki:ro`,
    '-v',
    `${join(root, 'cassettes')}:/run/prometheus/cassettes:ro`,
    ...extraMounts.flatMap((m) => ['-v', m]),
    IMAGE,
  ];
}

/** A boot that must not serve: run attached with a deadline; a hang is a failure of the proof, not a refusal. */
function refusedBoot(label, options, expected, exitCode) {
  const name = `${PREFIX}-refusal`;
  docker(['rm', '-f', name]);
  const r = docker(['run', '--name', name, ...curatorArguments(options)], { timeout: 90_000 });
  const state = docker(['inspect', '--format', '{{.State.Running}}|{{.State.ExitCode}}', name]).out.trim();
  docker(['rm', '-f', name]);
  const output = `${r.out}\n${r.err}`;
  const [running, code] = state.split('|');
  const exited = running === 'false' && (exitCode === undefined ? code !== '0' : code === String(exitCode));
  check(
    label,
    exited && expected.test(output) && !output.includes('CURATOR_SERVING'),
    `state ${state} | ${oneLine(output)}`,
  );
}

const inspect = (name, format) => docker(['inspect', '--format', format, name]).out.trim();
const heartbeatAt = (name) =>
  Number(docker(['exec', name, 'stat', '-c', '%Y', '/tmp/curator.heartbeat']).out.trim() || 0);

async function waitFor(what, fn, seconds) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (fn()) return true;
    if (Date.now() > end) return false;
    await sleep(2000);
  }
}

/** Served and rendered INSIDE the image with no network at all: a page whose text only JavaScript writes, then the two sandboxed extractors. */
const RENDER_SCRIPT = `
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { DomainAllowlist } from '/app/dist-prod/crawler/allowlist.js';
import { RequestGuard } from '/app/dist-prod/crawler/request-guard.js';
import { GuardedHttpClient } from '/app/dist-prod/crawler/guarded-http.js';
import { PlaywrightJsRenderer } from '/app/dist-prod/crawler/tier2-playwright.js';
import { ExtractionSandbox, SandboxedHtmlExtractor, SandboxedPdfExtractor } from '/app/dist-prod/crawler/extraction-sandbox.js';

const page = '<!doctype html><html lang="en"><head><title>p65</title></head><body><h1>Admissions</h1><div id="o"></div>'
  + '<script>document.getElementById("o").textContent = "written-by-" + "javascript";</script></body></html>';
const server = createServer((req, res) => {
  if (req.url !== '/') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
});
await new Promise((resolve) => server.listen(8099, 'localhost', resolve));
const local = new Set(['localhost']);
const allowlist = new DomainAllowlist([{ host: 'localhost', allow_subdomains: false, default_fetch_mode: 'JS_CATALOG', active: true }], { nonDefaultPortHosts: local });
const client = new GuardedHttpClient(new RequestGuard(allowlist, { nonPublicAllowedHosts: local }), { userAgent: 'p65-proof' });
const renderer = new PlaywrightJsRenderer(client, 'p65-proof');
const outcome = await renderer.render(new URL('http://localhost:8099/'));
console.log('RENDER ' + outcome.kind + ' ' + (JSON.stringify(outcome).includes('written-by-javascript') ? 'SCRIPT_RAN' : 'NO_SCRIPT') + ' ' + JSON.stringify(outcome).slice(0, 300));
const sandbox = new ExtractionSandbox();
const html = await new SandboxedHtmlExtractor(sandbox, allowlist).extract(outcome.html, 'http://localhost:8099/', 'en');
console.log('HTML ' + (html.cleanText.includes('written-by-javascript') ? 'OK' : 'EMPTY'));
const stream = 'BT /F1 24 Tf 40 100 Td (Admissions 2027) Tj ET';
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  '<< /Length ' + stream.length + ' >>\\nstream\\n' + stream + '\\nendstream',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
];
const pdf = '%PDF-1.4\\n' + objects.map((o, i) => (i + 1) + ' 0 obj\\n' + o + '\\nendobj\\n').join('') + 'trailer\\n<< /Root 1 0 R >>\\n%%EOF\\n';
const text = await new SandboxedPdfExtractor(sandbox).extract(new TextEncoder().encode(pdf));
console.log('PDF ' + (JSON.stringify(text).includes('Admissions 2027') ? 'OK' : 'EMPTY'));
console.log('PEAK_BYTES ' + readFileSync('/sys/fs/cgroup/memory.peak', 'utf8').trim());
await renderer.close();
server.close();
`;

function render(extraEnv) {
  return docker(
    [
      'run',
      '--rm',
      '--name',
      `${PREFIX}-render`,
      ...HARDENING,
      '--network',
      'none',
      ...extraEnv.flatMap((e) => ['-e', e]),
      '-v',
      `${join(WORK, 'render.mjs')}:/app/p65-render.mjs:ro`,
      IMAGE,
      'node',
      '/app/p65-render.mjs',
    ],
    { timeout: 120_000 },
  );
}

function build(target, tag, labels) {
  const started = Date.now();
  const r = docker(
    [
      'build',
      '-f',
      'deploy/images/Dockerfile',
      '--target',
      target,
      ...labels.flatMap((l) => ['--label', l]),
      '-t',
      tag,
      '.',
    ],
    { cwd: root },
  );
  if (r.code !== 0) throw new Error(`build ${target}: ${r.err.slice(-2000)}`);
  console.log(`built ${target} as ${tag} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
}

function prodImageCheck(args) {
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'prod-image-check.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...env, PROD_IMAGE_CHECK_PREFIX: `${PREFIX}-imgcheck` },
  });
  return { code: r.status ?? 1, out: `${r.stdout}\n${r.stderr}`.trim() };
}

async function proofs() {
  mkdirSync(WORK, { recursive: true });
  writeFileSync(join(WORK, 'render.mjs'), RENDER_SCRIPT);

  // ------------------------------------------------------------------ the image
  const hash = sourceHash(root);
  build('wiki-curator', IMAGE, [`${SOURCE_HASH_LABEL}=${hash}`]);
  build('migrate', MIGRATE_IMAGE, []);
  check(
    'the image carries the source hash of this tree',
    inspect(IMAGE, `{{index .Config.Labels "${SOURCE_HASH_LABEL}"}}`) === hash,
  );
  check('the image runs as uid 10012', inspect(IMAGE, '{{.Config.User}}') === '10012:10012');
  console.log(`image size bytes: ${inspect(IMAGE, '{{.Size}}')}`);
  const clean = prodImageCheck([IMAGE, '--role', 'wiki-curator']);
  check('prod-image-check: the curator image has no violation', clean.code === 0, oneLine(clean.out));
  writeFileSync(
    join(WORK, 'planted.Dockerfile'),
    [
      `FROM ${IMAGE}`,
      'USER root',
      "RUN d=$(readlink -f /app/node_modules/@prometheus/infra-adapters) && mkdir -p $d/dist/local && echo 'export {};' > $d/dist/local/planted.js",
      'USER 10012:10012',
      '',
    ].join('\n'),
  );
  must(['build', '-f', join(WORK, 'planted.Dockerfile'), '-t', PLANTED_IMAGE, WORK]);
  const planted = prodImageCheck([PLANTED_IMAGE, '--role', 'wiki-curator']);
  check(
    'CONTROL: a planted infra-adapters/dist/local file makes prod-image-check fail (IMAGE_LOCAL_FAKE)',
    planted.code === 1 && planted.out.includes('IMAGE_LOCAL_FAKE') && planted.out.includes('planted.js'),
    oneLine(planted.out),
  );

  const rendered = render([]);
  check(
    'a fixture page renders inside the image with no network (JavaScript ran; HTML and PDF extraction work)',
    rendered.code === 0 &&
      /RENDER RENDERED SCRIPT_RAN/.test(rendered.out) &&
      rendered.out.includes('HTML OK') &&
      rendered.out.includes('PDF OK'),
    oneLine(rendered.code === 0 ? rendered.out : rendered.err + rendered.out),
  );
  console.log(`render peak memory bytes: ${/PEAK_BYTES (\d+)/.exec(rendered.out)?.[1] ?? 'unknown'}`);
  const noBrowser = render(['PLAYWRIGHT_BROWSERS_PATH=/tmp/none']);
  check(
    'CONTROL: without the baked browser the same page does not render',
    !noBrowser.out.includes('RENDER RENDERED'),
    oneLine(noBrowser.out + noBrowser.err),
  );

  // ------------------------------------------------------------------ the scratch stack
  const init = runScratch(
    root,
    PROJECT,
    ['init', '--https-port', '9463', '--http-port', '9100', '--mailpit-port', '8846'],
    { env: { ...env, SELFHOST_PROJECT: PROJECT } },
  );
  if (init.code !== 0) throw new Error(`init: ${oneLine(init.err || init.out)}`);
  const up = compose(['up', '-d', '--wait', '--wait-timeout', '180', 'postgres', 'valkey', 'minio']);
  if (up.code !== 0) throw new Error(`up: ${oneLine(up.err)}`);
  for (const job of ['minio-init', 'migrate']) {
    const r = compose(['up', '--no-deps', '--exit-code-from', job, job]);
    if (r.code !== 0) throw new Error(`${job}: ${oneLine(r.out + r.err)}`);
  }
  secretsVolume(GOOD);
  build('curator-net', SIDECAR_IMAGE, []);
  must([
    'run',
    '-d',
    '--name',
    SIDECAR,
    '--network',
    NETWORK,
    '--user',
    '0:0',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'NET_ADMIN',
    '--security-opt',
    'no-new-privileges',
    '--init',
    '--tmpfs',
    '/tmp',
    '-e',
    `EGRESS_POSTGRES_ADDRESS=${env.SELFHOST_POSTGRES_ADDRESS}`,
    '-e',
    `EGRESS_VALKEY_ADDRESS=${env.SELFHOST_VALKEY_ADDRESS}`,
    '-e',
    `EGRESS_MINIO_ADDRESS=${env.SELFHOST_MINIO_ADDRESS}`,
    SIDECAR_IMAGE,
  ]);
  const guarded = await waitFor(
    'sidecar',
    () => docker(['logs', SIDECAR]).out.includes('EGRESS_SELF_TEST_PASSED'),
    60,
  );
  if (!guarded) throw new Error(`sidecar: ${oneLine(docker(['logs', SIDECAR]).out)}`);

  // ------------------------------------------------------------------ the good boot (the control of every refusal below)
  docker(['rm', '-f', CURATOR]);
  must(['run', '-d', '--name', CURATOR, ...curatorArguments()]);
  const healthy = await waitFor(
    'healthy',
    () => inspect(CURATOR, '{{.State.Health.Status}}') === 'healthy',
    120,
  );
  const log = docker(['logs', CURATOR]);
  check(
    'CONTROL: the right marker, CA and logins: the curator serves and is healthy',
    healthy && `${log.out}${log.err}`.includes('CURATOR_SERVING'),
    oneLine(log.out + log.err),
  );
  const first = heartbeatAt(CURATOR);
  await sleep(7000);
  const second = heartbeatAt(CURATOR);
  check('the heartbeat file advances while it serves', first > 0 && second > first, `${first} -> ${second}`);
  check(
    'no secret value is in the log',
    helper(
      [`${GOOD}:/s:ro`],
      'cat /s/wiki_writer_db_password; echo; cat /s/valkey_password; echo; cat /s/s3_curator_secret_access_key',
    )
      .split(/\r?\n/)
      .filter(Boolean)
      .every((value) => !`${log.out}${log.err}`.includes(value)),
  );
  await sleep(20_000);
  console.log(
    `idle memory: ${docker(['stats', '--no-stream', '--format', '{{.MemUsage}} | pids {{.PIDs}}', CURATOR]).out.trim()}`,
  );
  const stopping = Date.now();
  must(['stop', '-t', '35', CURATOR]);
  const stopped = docker(['logs', CURATOR]);
  check(
    'SIGTERM ends it cleanly: exit 0 after DRAIN_DONE',
    inspect(CURATOR, '{{.State.ExitCode}}') === '0' && `${stopped.out}${stopped.err}`.includes('DRAIN_DONE'),
    `${((Date.now() - stopping) / 1000).toFixed(1)} s`,
  );
  docker(['rm', '-f', CURATOR]);

  // ------------------------------------------------------------------ refusals
  refusedBoot(
    'wrong marker refused: a LIVE curator on a rehearsal database',
    {
      overrides: {
        VENDOR_MODE: 'live',
        EDGE_MODE: 'acme',
        PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
        AI_MODE: 'live',
        AI_CASSETTE_DIR: '',
        OPENAI_PII_ALLOWED_HOSTS: '*.openai.azure.com',
        VERTEX_PII_ALLOWED_HOSTS: '*-aiplatform.googleapis.com',
      },
    },
    /REHEARSAL_DATA_PRESENT/,
    2,
  );
  // a public CA bundle is the wrong anchor for the stack's private PKI
  writeFileSync(
    join(WORK, 'wrong-ca.pem'),
    must([
      'run',
      '--rm',
      '--name',
      `${PREFIX}-ca`,
      '--network',
      'none',
      '--entrypoint',
      'cat',
      HELPER_IMAGE,
      '/etc/ssl/certs/ca-certificates.crt',
    ]),
  );
  const wrongCa = [`${join(WORK, 'wrong-ca.pem')}:/run/prometheus/wrong-ca.pem:ro`];
  for (const [store, variable] of [
    ['Postgres', 'PG_SSLROOTCERT'],
    ['object store', 'S3_CA_PATH'],
    ['Valkey', 'VALKEY_CA_PATH'],
  ])
    refusedBoot(
      `wrong CA refused: ${store}`,
      { overrides: { [variable]: '/run/prometheus/wrong-ca.pem' }, extraMounts: wrongCa },
      /certificate|CERT_|self.signed|local issuer/i,
    );
  for (const [store, file, expected] of [
    ['Postgres', 'wiki_writer_db_password', /password authentication failed|28P01/i],
    ['object store', 's3_curator_secret_access_key', /SignatureDoesNotMatch|signature|403|AccessDenied/i],
    ['Valkey', 'valkey_password', /WRONGPASS|NOAUTH|AUTH|max retries|ReplyError/i],
  ]) {
    const volume = `${PREFIX}-bad-${file.replaceAll('_', '-')}`;
    secretsVolume(volume, file);
    refusedBoot(`wrong login refused: ${store}`, { secrets: volume }, expected);
  }
  const psql = (statement) => {
    const r = compose([
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'prometheus',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      statement,
    ]);
    if (r.code !== 0) throw new Error(`psql: ${oneLine(r.err)}`);
  };
  psql('CREATE ROLE p65_probe_member NOLOGIN');
  psql('GRANT ops_admin TO p65_probe_member');
  refusedBoot('a member of ops_admin refused (sealed-admin check)', {}, /ops_admin|OPS_ADMIN/);
  psql('REVOKE ops_admin FROM p65_probe_member');
  psql('DROP ROLE p65_probe_member');
}

function cleanUp() {
  docker([
    'rm',
    '-f',
    CURATOR,
    SIDECAR,
    `${PREFIX}-refusal`,
    `${PREFIX}-render`,
    `${PREFIX}-helper`,
    `${PREFIX}-ca`,
  ]);
  compose(['down', '--volumes', '--remove-orphans', '--timeout', '30']);
  const volumes = docker(['volume', 'ls', '--format', '{{.Name}}']).out.split(/\r?\n/);
  for (const name of volumes)
    if (name.startsWith(`${PROJECT}_`) || name === GOOD || name.startsWith(`${PREFIX}-bad-`))
      docker(['volume', 'rm', name]);
  for (const image of [PLANTED_IMAGE, IMAGE, MIGRATE_IMAGE, SIDECAR_IMAGE]) docker(['image', 'rm', image]);
  rmSync(join(DEPLOY, 'selfhost', 'generated', PROJECT), { recursive: true, force: true });
  rmSync(WORK, { recursive: true, force: true });
}

try {
  await proofs();
} catch (error) {
  check('the proof ran to its end', false, error instanceof Error ? error.message : String(error));
} finally {
  cleanUp();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
