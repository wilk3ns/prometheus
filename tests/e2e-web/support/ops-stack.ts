import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The T7 M-C1 ops journey's side of the local stack: the provisioning CLI (`apps/core/dist/cli/ops-admin.js`, the ONLY way an admin or a
 * passkey is created, TC-19 F-15) against the journey's scratch database (`JOURNEY_PG_DATABASE`, a `*_it` name). The ops-api itself runs
 * outside the spec (see playwright.journey.config.ts, project ops-journey). Passwords are the local dev roles' (read from the local secret
 * files the same way tests/e2e/support/smoke-ops.ts does, never printed).
 */
const ROOT = join(import.meta.dirname, '../../..');
export const OPS_ADMIN_CLI = join(ROOT, 'apps/core/dist/cli/ops-admin.js');

function devPassword(name: string, fallback: string): string {
  try {
    return readFileSync(join(process.env['SECRETS_DIR'] ?? join(ROOT, '.secrets'), name), 'utf8').trim();
  } catch {
    return fallback;
  }
}

export function journeyDatabase(): string {
  const db = process.env['JOURNEY_PG_DATABASE'] ?? '';
  if (!/^prometheus_[a-z0-9_]+_it$/.test(db) || db === 'prometheus_it')
    throw new Error(
      'JOURNEY_PG_DATABASE must be a scratch prometheus_*_it database (never prometheus or prometheus_it)',
    );
  return db;
}

const pgUrl = (user: string, password: string): string =>
  `postgres://${user}:${encodeURIComponent(password)}@${process.env['PG_HOST'] ?? 'localhost'}:${process.env['PG_PORT'] ?? '5432'}/${journeyDatabase()}`;

/** The relying party of the edge: `ops.<PUBLIC_BASE_DOMAIN>` and the edge origin the browser sends. */
export const OPS_EDGE_ORIGIN = `http://ops.prometheusedu.localhost:${process.env['EDGE_PORT'] ?? '7080'}`;

export function opsAdminEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    INFRA_PROFILE: 'local',
    PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
    OPS_ORIGIN: OPS_EDGE_ORIGIN,
    OPS_ADMIN_DATABASE_URL: pgUrl(
      'migrator_local',
      devPassword('migrator_local_db_password', 'dev_migrator_local'),
    ),
  };
}

export function opsApiEnv(port: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    INFRA_PROFILE: 'local',
    PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
    OPS_ORIGIN: OPS_EDGE_ORIGIN,
    OPS_API_HTTP_PORT: port,
    CLIENT_IP_HEADER: 'cf-connecting-ip',
    CORE_TELEMETRY_DRAIN_INTERVAL_MS: '0',
    OPS_API_SERVER_DATABASE_URL: pgUrl(
      'ops_api_server',
      devPassword('ops_api_server_db_password', 'dev_ops_api_server'),
    ),
  };
}

function cli(args: readonly string[]): string {
  const res = spawnSync(process.execPath, [OPS_ADMIN_CLI, ...args], { env: opsAdminEnv(), encoding: 'utf8' });
  if (res.status !== 0)
    throw new Error(`ops:admin ${args[0] ?? ''} exited ${String(res.status)}: ${res.stderr.slice(-600)}`);
  return res.stdout;
}

/** `ops:admin create`: a seeded test admin of `role` (synthetic e-mail, never a real person). */
export function createAdmin(email: string, role: string): void {
  cli([
    'create',
    '--email',
    email,
    '--name',
    `Journey ${role}`,
    '--role',
    role,
    '--reason',
    'T7 M-C1 ops journey seed',
  ]);
}

/** `ops:admin suspend`: suspends the admin and revokes every live session of it on the server (a real session end, R5a N-2). */
export function suspendAdmin(email: string): void {
  cli(['suspend', '--email', email, '--reason', 'T7 ops journey: a session ended server-side']);
}

/** `ops:admin enroll-start`: the state file's text (the page reads only its `options`). */
export function enrollStart(email: string): {
  readonly text: string;
  readonly finish: (response: string) => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'ops-enrol-'));
  const state = join(dir, 'state.json');
  cli(['enroll-start', '--email', email, '--out', state]);
  const text = readFileSync(state, 'utf8');
  return {
    text,
    finish: (response) => {
      const file = join(dir, 'response.json');
      writeFileSync(file, response);
      try {
        cli([
          'enroll-finish',
          '--state',
          state,
          '--response',
          file,
          '--reason',
          'T7 M-C1 ops journey passkey',
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
