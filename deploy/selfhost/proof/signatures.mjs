// T8 P6-7: fresh malware signatures, for real, on the RUNNING smoke stack (`smoke.mjs up signin documents` first, `smoke.mjs down` after). It points the smoke's updater, which normally has no mirror, at
// database.clamav.net ONCE (a real download, so not part of the smoke or CI), and proves that the updater's database test fits its limit, that clamd picks the new database up by itself, and that the P1
// "signatures are old" ticket then closes by itself.
//   node deploy/selfhost/proof/signatures.mjs
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const PROJECT = 'prometheus-selfhost-smoke';
const container = (service) => `${PROJECT}-${service}-1`;
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ` | ${detail}`}`);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The environment the smoke's compose calls use: the caller's minus everything the stack reads. */
const read = (file) => readFileSync(join(root, 'deploy', file), 'utf8');
const names = new Set();
for (const file of ['selfhost/compose.yaml', 'selfhost/compose.rehearsal.yaml'])
  for (const m of read(file).matchAll(/\$\{([A-Z0-9_]+)/g)) names.add(m[1]);
for (const m of read('selfhost/smoke.env').matchAll(/^([A-Z0-9_]+)=/gm)) names.add(m[1]);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !names.has(k) && !k.startsWith('COMPOSE_')),
);
env.MSYS_NO_PATHCONV = '1';
env.CLAMAV_DATABASE_MIRROR = 'database.clamav.net';

const docker = (args, options = {}) =>
  spawnSync('docker', args, { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024, ...options });
const sql = (statement) =>
  docker([
    'exec',
    container('postgres'),
    'psql',
    '-U',
    'postgres',
    '-d',
    'prometheus',
    '-tAc',
    statement,
  ]).stdout.trim();
const version = () =>
  docker(['exec', container('clamd'), 'sh', '-c', "printf 'zVERSION\\0' | nc 127.0.0.1 3310"])
    .stdout.replace(/\0/g, '')
    .trim();
const openTickets = () =>
  sql(
    "select priority || ':' || status from ops.discrepancy_ticket where category = 'SCANNER_SIGNATURES_STALE' order by created_at",
  );
const logs = (service) => {
  const r = docker(['logs', container(service)]);
  return `${r.stdout}\n${r.stderr}`;
};

const before = version();
console.log(`  before: ${before} | tickets ${openTickets()}`);
check(
  'before: the database baked into the image is old and its P1 ticket is open',
  /P1:OPEN/.test(openTickets()),
  openTickets(),
);

const started = Date.now();
const up = docker(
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
    'up',
    '-d',
    '--no-deps',
    'clamav-updater',
  ],
  { cwd: join(root, 'deploy') },
);
check('the updater is pointed at database.clamav.net', up.status === 0, up.stderr.trim().split('\n').pop());

let tested = false;
for (let i = 0; i < 180 && !tested; i += 1) {
  await sleep(5000);
  tested = /daily\.c[lv]d updated|daily database (is )?(updated|up[- ]to[- ]date)/i.test(
    logs('clamav-updater'),
  );
}
check(
  'freshclam downloads, tests and installs a newer daily database',
  tested,
  `after ${String(Math.round((Date.now() - started) / 1000))}s: ${logs('clamav-updater')
    .split('\n')
    .filter((l) => /updated|Downloading|up.to.date|ERROR|WARNING/i.test(l))
    .slice(-6)
    .join(' / ')}`,
);
const state = docker([
  'inspect',
  container('clamav-updater'),
  '--format',
  '{{.State.OOMKilled}} {{.RestartCount}}',
]).stdout.trim();
check(
  'the database test fitted the updater’s limit (not OOM-killed, never restarted)',
  state === 'false 0',
  state,
);

let after = version();
let tickets = openTickets();
for (let i = 0; i < 180 && (after === before || /OPEN/.test(tickets)); i += 1) {
  await sleep(5000);
  after = version();
  tickets = openTickets();
}
check(
  'clamd loads the new database by itself (SelfCheck, nothing sent to it)',
  after !== before && after !== '',
  `${before} -> ${after}`,
);
check(
  'the "signatures are old" P1 ticket closes by itself',
  tickets !== '' && !/OPEN/.test(tickets),
  `${tickets} after ${String(Math.round((Date.now() - started) / 1000))}s; ${sql("select resolution_note from ops.discrepancy_ticket where category = 'SCANNER_SIGNATURES_STALE' limit 1")}`,
);
console.log(
  `  updater downloads: ${logs('clamav-updater')
    .split('\n')
    .filter((l) => /database|cdiff|cvd/i.test(l))
    .slice(0, 20)
    .join(' / ')}`,
);
const size = docker([
  'exec',
  container('clamd'),
  'sh',
  '-c',
  'du -sk /var/lib/clamav; ls -l /var/lib/clamav',
]).stdout.trim();
console.log(`  signature volume: ${size.replace(/\n/g, ' | ')}`);

const failed = results.filter((ok) => !ok).length;
console.log(`\n${String(results.length - failed)} passed, ${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);
