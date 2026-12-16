import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loginAccepted, openSession, type SqlSession } from '@prometheus/db';
import { adminUrl } from '../../../scripts/env.mjs';
import { createMigrationLoginRoles, DEV_PASSWORDS, type LoginPasswords } from '../src/roles.js';

/**
 * R1 early read M-7, the proof that no development password works at any moment of a migrate run. It needs a FRESH Postgres cluster (roles are cluster-wide), so it is a script, not an `it`
 * test (the IT project resets a database on its own cluster first): `PG_CONTAINER=prometheus-probe-<name> PG_PORT=<port> ... pnpm exec tsx apps/migrate/test/fresh-cluster-proof.ts`.
 *   1. CONTROL on database A: `dbmate up` alone (what migrate did before). The development passwords of `app_core` and `wiki_writer` LOG IN: the window is real.
 *   2. The roles are dropped with database A.
 *   3. On database B: {@link createMigrationLoginRoles}, then `dbmate up`, then the process "dies" (nothing else runs). Every development login is refused, for every role the stack has.
 * Exits 0 only when both halves hold. It prints role names and booleans, never a password.
 */
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const container = process.env['PG_CONTAINER'] ?? '';
if (!container.startsWith('prometheus-probe-')) {
  console.error(
    'refused: PG_CONTAINER must name a throwaway prometheus-probe-* container (this script drops roles)',
  );
  process.exit(2);
}
const ROLES = ['app_core', 'wiki_writer', 'dbos_sys', 'tel_ingest_login', 'ops_api_server'] as const;
const random = (): string => randomBytes(24).toString('base64url');
const real = Object.fromEntries(ROLES.map((r) => [r, random()])) as LoginPasswords;

const base = new URL(adminUrl('postgres'));
const optionsFor = (database: string, user: string, password: string) => ({
  host: base.hostname,
  port: Number(base.port),
  database,
  user,
  password,
  sslmode: 'disable' as const,
});
const admin = (database: string): Promise<SqlSession> =>
  openSession(optionsFor(database, decodeURIComponent(base.username), decodeURIComponent(base.password)));

function dbmateUp(database: string): void {
  const manifest = createRequire(import.meta.url).resolve('dbmate/package.json');
  const cli = join(
    dirname(manifest),
    (JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { dbmate: string } }).bin.dbmate,
  );
  const res = spawnSync(
    process.execPath,
    [
      cli,
      '--url',
      adminUrl(database),
      '--migrations-dir',
      join(REPO, 'db/migrations'),
      '--no-dump-schema',
      '--wait',
      'up',
    ],
    { stdio: 'ignore' },
  );
  if (res.status !== 0) throw new Error(`dbmate up failed on ${database}`);
}

async function devLogins(database: string): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const role of ROLES) {
    const dev = DEV_PASSWORDS[role];
    out[role] = dev === undefined ? false : await loginAccepted(optionsFor(database, role, dev));
  }
  return out;
}

async function main(): Promise<void> {
  const root = await admin('postgres');
  const existing = await root.query<{ rolname: string }>(
    `SELECT rolname FROM pg_roles WHERE rolname = ANY($1)`,
    [[...ROLES]],
  );
  if (existing.rows.length > 0) throw new Error('this cluster is not fresh: a stack login already exists');
  let failed = false;

  await root.query('CREATE DATABASE prometheus_fresh_ctl_it');
  dbmateUp('prometheus_fresh_ctl_it');
  const control = await devLogins('prometheus_fresh_ctl_it');
  console.log(JSON.stringify({ step: 'CONTROL dbmate up alone, development logins accepted', control }));
  if (!control['app_core'] || !control['wiki_writer']) {
    console.log('FAIL: the control did not show the window (the proof proves nothing)');
    failed = true;
  }
  await root.query('DROP DATABASE prometheus_fresh_ctl_it');
  for (const role of ['app_core', 'wiki_writer', 'dbos_sys']) await root.query(`DROP ROLE ${role}`);

  await root.query('CREATE DATABASE prometheus_fresh_it');
  const early = await admin('prometheus_fresh_it');
  await createMigrationLoginRoles(early, real);
  await early.end();
  dbmateUp('prometheus_fresh_it');
  // the process is killed here: provisioning never runs
  const after = await devLogins('prometheus_fresh_it');
  const realOk: Record<string, boolean> = {};
  for (const role of ['app_core', 'wiki_writer', 'dbos_sys'] as const)
    realOk[role] = await loginAccepted(optionsFor('prometheus_fresh_it', role, real[role]));
  console.log(
    JSON.stringify({
      step: 'PROOF create logins, dbmate up, killed: development logins accepted',
      after,
      realPasswordAccepted: realOk,
    }),
  );
  if (Object.values(after).some(Boolean)) {
    console.log('FAIL: a development password logs in');
    failed = true;
  }
  if (!Object.values(realOk).every(Boolean)) {
    console.log(
      'FAIL: the real password of a migration login does not log in (a refused dev login would prove nothing)',
    );
    failed = true;
  }
  await root.end();
  process.exit(failed ? 1 : 0);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'unknown');
  process.exit(1);
});
