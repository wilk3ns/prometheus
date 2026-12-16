// Local 4-origin edge tooling (ENG-T7 M-D1, ADR-S-T7-15). Only ever touches the `edge` compose service of project `prometheus`.
//   node scripts/edge/edge.mjs render [--check]   write (or verify) deploy/edge/Caddyfile.local from deploy/edge/matrix.mjs
//   node scripts/edge/edge.mjs up                  start the edge on 127.0.0.1:${EDGE_PORT:-7080} (needs `pnpm build` for the three dist/ trees)
//   node scripts/edge/edge.mjs down                stop and remove the edge service (nothing else)
//   node scripts/edge/edge.mjs test [playwright args]  edge specs against throwaway upstream stubs on 18787 / 18788 / 17111
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { renderCaddyfile } from '../../deploy/edge/render-caddyfile.mjs';
import { localEdge, prepareRoot } from '../../tests/e2e-web/support/runtime-config.ts';
import { REPO_ROOT } from '../env.mjs';

const COMPOSE = join(REPO_ROOT, 'deploy/compose/compose.yaml');
const CADDYFILE = join(REPO_ROOT, 'deploy/edge/Caddyfile.local');
/** The three mounted trees: a default under apps/, or the override compose reads (EDGE_WEB_PUBLIC_DIST / EDGE_WEB_APP_DIST / EDGE_WEB_OPS_DIST: a local-adapter build must not overwrite the prod dist; relative to the compose dir like compose). */
const DIST_MOUNTS = [
  ['EDGE_WEB_PUBLIC_DIST', 'apps/web-public/dist/client'],
  ['EDGE_WEB_APP_DIST', 'apps/web-app/dist'],
  ['EDGE_WEB_OPS_DIST', 'apps/web-ops/dist'],
];
const distOf = (/** @type {readonly string[]} */ [variable, fallback]) =>
  process.env[variable] ? resolve(dirname(COMPOSE), process.env[variable]) : join(REPO_ROOT, fallback);
const DISTS = DIST_MOUNTS.map(distOf);
const FIXTURE_ROOT = join(REPO_ROOT, 'tests/e2e-web/.edge-fixture');
const SERVICE_CONTAINER = 'prometheus-edge-1';
const edgePort = () => process.env['EDGE_PORT'] ?? '7080';

const docker = (/** @type {string[]} */ args, /** @type {NodeJS.ProcessEnv} */ env = process.env) =>
  spawnSync('docker', args, { encoding: 'utf8', env });
const compose = (/** @type {string[]} */ args, /** @type {NodeJS.ProcessEnv} */ env = process.env) =>
  spawnSync('docker', ['compose', '-f', COMPOSE, '--profile', 'edge', ...args], { stdio: 'inherit', env });

/** Fails (exit 1) when the committed Caddyfile is not byte-identical to what the matrix renders now. */
function render(/** @type {boolean} */ check) {
  const wanted = renderCaddyfile({ profile: 'local' });
  if (check) {
    const have = existsSync(CADDYFILE) ? readFileSync(CADDYFILE, 'utf8') : '';
    if (have !== wanted) throw new Error('deploy/edge/Caddyfile.local is stale: run `pnpm edge:render`');
    console.log('edge: Caddyfile.local matches deploy/edge/matrix.mjs');
    return;
  }
  writeFileSync(CADDYFILE, wanted);
  console.log(`edge: wrote ${CADDYFILE}`);
}

function listening(/** @type {number} */ port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
  });
}

/** Refuses to bind a port something else owns; only our own edge container may already hold it. */
async function assertPortFree() {
  const port = Number(edgePort());
  if (!(await listening(port))) return;
  const owner = docker(['ps', '--filter', `publish=${port}`, '--format', '{{.Names}}']).stdout.split(/\r?\n/);
  if (!owner.includes(SERVICE_CONTAINER))
    throw new Error(`EDGE_PORT ${port} is in use by something other than ${SERVICE_CONTAINER}`);
}

function assertBuilt() {
  const missing = DISTS.filter((dir) => !existsSync(dir));
  if (missing.length > 0)
    throw new Error(`build the web apps first (\`pnpm build\`); missing: ${missing.join(', ')}`);
}

async function up(/** @type {NodeJS.ProcessEnv} */ env = process.env) {
  render(true);
  assertBuilt();
  await assertPortFree();
  const res = compose(['up', '-d', '--wait', '--force-recreate', 'edge'], env);
  if (res.status !== 0) throw new Error(`docker compose up edge exited ${String(res.status)}`);
  console.log(`edge: http://prometheusedu.localhost:${edgePort()}  (pay. app. ops. likewise)`);
}

function down() {
  const res = compose(['rm', '-sf', 'edge']);
  if (res.status !== 0) throw new Error(`docker compose rm edge exited ${String(res.status)}`);
}

/**
 * The public root of an edge TEST run: a copy of apps/web-public/dist/client, which must carry the real prerendered pay. shell (`pay/index.html`),
 * prepared as the edge image prepares its own (ADR-S-T8-04: `/runtime-config.js` written, the placeholder origins substituted). The real build
 * output is never written to.
 */
function prepareFixtureRoot() {
  rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  const publicRoot = join(FIXTURE_ROOT, 'public');
  mkdirSync(publicRoot, { recursive: true });
  cpSync(DISTS[0], publicRoot, { recursive: true });
  if (!existsSync(join(publicRoot, 'pay', 'index.html')))
    throw new Error(
      'apps/web-public/dist/client/pay/index.html is missing: build web-public first (pnpm build)',
    );
  prepareRoot(publicRoot, localEdge(edgePort()));
  return publicRoot.replaceAll('\\', '/');
}

async function test(/** @type {string[]} */ rest) {
  const publicRoot = prepareFixtureRoot();
  const env = {
    ...process.env,
    CORE_HTTP_PORT: '18787',
    OPS_API_HTTP_PORT: '18788',
    WEB_PUBLIC_SSR_PORT: '17111',
    EDGE_WEB_PUBLIC_DIST: publicRoot,
  };
  await up(env);
  try {
    const res = spawnSync(
      'pnpm',
      [
        '--filter',
        '@prometheus/e2e-web',
        'exec',
        'playwright',
        'test',
        '-c',
        'playwright.edge.config.ts',
        ...rest,
      ],
      {
        stdio: 'inherit',
        env,
        shell: process.platform === 'win32',
      },
    );
    process.exitCode = res.status ?? 1;
  } finally {
    down();
    rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  }
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'render') render(rest.includes('--check'));
  else if (command === 'up') await up();
  else if (command === 'down') down();
  else if (command === 'test') await test(rest);
  else throw new Error('usage: edge.mjs render [--check] | up | down | test [playwright args]');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
