// ENG-T7 M-D item 3 / gate G5: `smoke:t7`, the multi-origin browser smoke on the BUILT stack (core + ops-api from apps/core/dist, the
// Caddy edge serving the four origins, real Chromium). It does not build the server: like smoke:t1..t6 it runs after `pnpm build`.
// One ordered pass, on a FRESH scratch database it owns (dropped at the end):
//   0. `pnpm test:e2e-web` over the production builds (landing, SEO wiki, pay. shell; no server);
//   1. the local-adapter web builds the edge serves (web-app, web-public, web-ops; tests/e2e-web/dist/*, git-ignored), each root prepared
//      as the edge image prepares its own (ADR-S-T8-04): `/runtime-config.js` written, the placeholder origins substituted;
//   2. db reset + dev roles on PG_DATABASE (then the SEO wiki specs once more, SSR-rendered from this core: WIKI_E2E_API_ORIGIN, with
//      the one programme they expect QUARANTINED quarantined for that step only) (must be a prometheus_*_it scratch name), the core and the ops-api on loopback ports,
//      `pnpm e2e:seed` (catalogue), the edge (`pnpm edge:up`);
//   3. the journey projects of playwright.journey.config.ts in a fixed order: app first (its fresh-database Founding Beta case runs
//      before any journey sells the 50 seats), the student journeys that buy at its price, every ops. project, then campaigns-journey,
//      which needs a seat still free and ends the Founding Beta; the last student projects buy at whatever price is in force. Each
//      journey runs under the auto-guard (0 uncaught page / console errors, 0 pre-consent storage, nothing off-origin, axe WCAG 2.1 AA);
//   4. everything it started is stopped and the scratch database dropped, pass, fail or interrupt (SIGINT / SIGTERM); the exit code is the
//      pass/fail. The core's and the ops-api's output go to tests/e2e-web/smoke-t7-logs/test-results/ (git-ignored).
// Usage (from src/): node --conditions=@prometheus/source --import tsx scripts/init-local-secrets.mjs && PG_DATABASE=prometheus_<name>_it PROMETHEUS_VAULT_DIR=<vault>
//   node scripts/with-local-env.mjs node --import tsx tests/e2e-web/smoke-t7.ts
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLocalScratch } from './support/local-scratch.ts';
import { localEdge, prepareRoot } from './support/runtime-config.ts';
import { opsApiEnv } from './support/ops-stack.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DB = process.env['PG_DATABASE'] ?? '';
const CORE_PORT = process.env['SMOKE_T7_CORE_PORT'] ?? '18787';
const OPS_PORT = process.env['SMOKE_T7_OPS_PORT'] ?? '18788';
const EDGE = 'http://prometheusedu.localhost:7080';
const origin = (sub: string): string => `http://${sub}.prometheusedu.localhost:7080`;

// a scratch name on a LOCAL Postgres under the local profile, or nothing runs (support/local-scratch.ts)
assertLocalScratch(DB);
// the journeys' helpers (support/ops-stack.ts opsApiEnv, the scratch-db seeds) read the scratch database from here
process.env['JOURNEY_PG_DATABASE'] = DB;
if (process.env['PROMETHEUS_VAULT_DIR'] === undefined)
  throw new Error('smoke:t7 needs PROMETHEUS_VAULT_DIR (catalogue + mockups)');

const STUDENT = ['checkout-journey', 'intake-journey', 'matches-journey', 'pay-journey'];
const AFTER_BETA = ['applications-journey', 'mb5-journey', 'stage6-counselor-journey', 'p14-journey'];
const OPS = ['ops-journey', 'ops-mc4-journey', 'ops-mc5-journey'];

const children: ChildProcess[] = [];
const log = (line: string): void => console.log(`[smoke:t7] ${line}`);

function run(
  label: string,
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
  cwd = ROOT,
): number {
  log(`STEP ${label}`);
  const res = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    // only pnpm needs the shell on Windows (a .cmd); node and docker get their arguments unsplit (paths with spaces, the SQL)
    shell: process.platform === 'win32' && cmd === 'pnpm',
  });
  return res.status ?? 1;
}

function must(
  label: string,
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
  cwd = ROOT,
): void {
  if (run(label, cmd, args, env, cwd) !== 0) throw new Error(`${label} failed`);
}

/** core and ops-api output. Not Playwright's own test-results/ (each project run empties it; Windows refuses to delete an open log). */
const SERVER_LOGS = join(ROOT, 'tests/e2e-web/smoke-t7-logs/test-results');

/** the programme wiki.spec.ts expects QUARANTINED (its slug `wut-bsc-power-eng`) */
const QUARANTINED_PROGRAM = 'wut:bsc-power-eng';

/** one support/scratch-db.ts action on the scratch database; its stdout (trimmed) is the result */
function scratch(action: string, subject: string): string {
  log(`STEP scratch-db ${action}`);
  const res = spawnSync(process.execPath, ['--import', 'tsx', 'support/scratch-db.ts', DB, action, subject], {
    cwd: join(ROOT, 'tests/e2e-web'),
    env: process.env,
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(`scratch-db ${action} failed`);
  return res.stdout.trim();
}

const CORE_ENV: NodeJS.ProcessEnv = {
  PG_DATABASE: DB,
  CORE_HTTP_PORT: CORE_PORT,
  HTTP_PORT: CORE_PORT,
  PORT: CORE_PORT,
  APP_PUBLIC_ORIGIN: origin('app'),
  PAY_PUBLIC_ORIGIN: origin('pay'),
  OPS_ORIGIN: origin('ops'),
  PUBLIC_SITE_ORIGIN: EDGE,
  PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
  CLIENT_IP_HEADER: 'cf-connecting-ip',
  // never drain the shared telemetry stream from a scratch run
  CORE_TELEMETRY_DRAIN_INTERVAL_MS: '0',
  FEATURE_ESSAY_REVIEW: 'on',
};

async function healthy(port: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`nothing healthy on ${port}`);
}

function journeys(projects: readonly string[]): number {
  return run(
    `journeys: ${projects.join(', ')}`,
    'pnpm',
    [
      '--filter',
      '@prometheus/e2e-web',
      'exec',
      'playwright',
      'test',
      '-c',
      'playwright.journey.config.ts',
      ...projects.flatMap((p) => ['--project', p]),
    ],
    { JOURNEY_PG_DATABASE: DB, PG_DATABASE: DB, CORE_HTTP_PORT: CORE_PORT, OPS_API_HTTP_PORT: OPS_PORT },
  );
}

let failed: string[] = [];
let edgeUp = false;
let tornDown = false;
/** 4. clean stop: everything started here, then the scratch database (once: from `finally` or from an interrupt) */
function teardown(): void {
  if (tornDown) return;
  tornDown = true;
  if (edgeUp) run('edge down', 'pnpm', ['edge:down']);
  for (const child of children) child.kill();
  run('drop scratch database', 'docker', [
    'compose',
    '-f',
    'deploy/compose/compose.yaml',
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'postgres',
    '-c',
    `DROP DATABASE IF EXISTS ${DB} WITH (FORCE);`,
  ]);
}
// an interrupted run (Ctrl+C, a CI cancel) stops the same things and drops the same database
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    log(`${signal}: stopping`);
    teardown();
    log('INTERRUPTED');
    process.exit(130);
  });
try {
  // 0. the production builds under their own CSP, no server: the landing (az/ru/en switch, landing_engaged_10s, zero storage), the SEO wiki
  //    pages, the pay. shell, every route's axe / CSP / storage auto-guard (`pnpm test:e2e-web`; the root script builds first)
  if (run('production builds: pnpm test:e2e-web', 'pnpm', ['--filter', '@prometheus/e2e-web', 'test']) !== 0)
    failed.push('static');
  // 1. the local-adapter web builds
  must(
    'web-app build (local adapters)',
    'pnpm',
    ['exec', 'vite', 'build', '--outDir', '../../tests/e2e-web/dist/web-app-local-edge', '--emptyOutDir'],
    { VITE_VENDOR_ADAPTERS: 'local' },
    join(ROOT, 'apps/web-app'),
  );
  must(
    'web-public build (local payment UI)',
    'pnpm',
    ['exec', 'astro', 'build', '--outDir', 'dist/local-edge'],
    { PUBLIC_PAYMENT_UI: 'local' },
    join(ROOT, 'apps/web-public'),
  );
  must(
    'web-ops build (its own root: the runtime config names the local document store)',
    'pnpm',
    ['exec', 'vite', 'build', '--outDir', '../../tests/e2e-web/dist/web-ops-local-edge', '--emptyOutDir'],
    {},
    join(ROOT, 'apps/web-ops'),
  );
  // ADR-S-T8-04: what the edge image does at start, on these test roots only (never on a dist/ that ships)
  for (const root of [
    'tests/e2e-web/dist/web-app-local-edge',
    'apps/web-public/dist/local-edge/client',
    'tests/e2e-web/dist/web-ops-local-edge',
  ])
    prepareRoot(join(ROOT, root), localEdge());
  // 2. a fresh scratch database, the servers, the catalogue, the edge
  must('db reset', process.execPath, ['scripts/db.mjs', 'reset'], { PG_DATABASE: DB });
  must('db dev roles', process.execPath, ['scripts/db.mjs', 'dev-roles'], { PG_DATABASE: DB });
  log(`START core + ops-api (output: ${SERVER_LOGS})`);
  mkdirSync(SERVER_LOGS, { recursive: true });
  const serverLog = (name: string): ['ignore', number, number] => {
    const fd = openSync(join(SERVER_LOGS, name), 'w');
    return ['ignore', fd, fd];
  };
  children.push(
    spawn(process.execPath, ['apps/core/dist/server.js'], {
      cwd: ROOT,
      env: { ...process.env, ...CORE_ENV },
      stdio: serverLog('core.log'),
    }),
  );
  children.push(
    spawn(process.execPath, ['apps/core/dist/ops-server.js'], {
      cwd: ROOT,
      env: { ...process.env, JOURNEY_PG_DATABASE: DB, ...opsApiEnv(OPS_PORT) },
      stdio: serverLog('ops-api.log'),
    }),
  );
  await healthy(CORE_PORT);
  await healthy(OPS_PORT);
  must('catalogue seed', 'pnpm', ['e2e:seed'], { PG_DATABASE: DB, CORE_HTTP_PORT: CORE_PORT });
  must('edge up', 'pnpm', ['edge:up'], {
    EDGE_WEB_APP_DIST: join(ROOT, 'tests/e2e-web/dist/web-app-local-edge'),
    EDGE_WEB_PUBLIC_DIST: join(ROOT, 'apps/web-public/dist/local-edge/client'),
    EDGE_WEB_OPS_DIST: join(ROOT, 'tests/e2e-web/dist/web-ops-local-edge'),
    CORE_HTTP_PORT: CORE_PORT,
    OPS_API_HTTP_PORT: OPS_PORT,
  });
  edgeUp = true;
  // the SEO wiki citation pages SSR-rendered from THIS core (its catalogue seed carries the golden Wiki records), not the recorded API.
  // The specs' 404 / sitemap cases need one WUT programme QUARANTINED, as it was when the API was recorded (support/wiki-api-record.ts):
  // quarantined here before the first wiki read (the core memoises its slug catalogue for 60 s from that read), restored right after,
  // so the journeys match against the catalogue as seeded.
  const quarantined = scratch('wiki-quarantine', QUARANTINED_PROGRAM);
  const wikiStatus = run(
    'SEO wiki pages against the live core',
    'pnpm',
    ['--filter', '@prometheus/e2e-web', 'exec', 'playwright', 'test', '--project', 'wiki'],
    { WIKI_E2E_API_ORIGIN: `http://127.0.0.1:${CORE_PORT}` },
  );
  scratch('wiki-restore', quarantined);
  if (wikiStatus !== 0) failed.push('wiki-live');
  // 3. the journeys, in order (the fresh-database Founding Beta case first)
  for (const [label, projects] of [
    ['app', ['app-journey']],
    ['student', STUDENT],
    ['ops', OPS],
    ['campaigns', ['campaigns-journey']],
    ['student, after the Beta', AFTER_BETA],
  ] as const)
    if (journeys(projects) !== 0) failed.push(label);
} catch (error) {
  failed = [...failed, error instanceof Error ? error.message : String(error)];
} finally {
  teardown();
}
log(failed.length === 0 ? 'PASS' : `FAIL: ${failed.join('; ')}`);
process.exit(failed.length === 0 ? 0 : 1);
