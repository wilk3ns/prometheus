import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Test-only superuser SQL through the compose postgres container (the same path `scripts/db.mjs` uses). It can rewrite
 * WORM tables and functions, so it is FAIL-CLOSED (consult-5 c): it refuses to run unless the process points at a local
 * host AND the database the superuser session actually lands in is an integration database (`*_it`). No password is
 * handled here (the container's local trust path), and production code never imports `@prometheus/db/testing`
 * (dependency-cruiser `no-test-imports-in-src`).
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);
const IT_DATABASE = /_it$/;

const compose = fileURLToPath(new URL('../../../deploy/compose/compose.yaml', import.meta.url));

function psql(statement: string): string {
  return execFileSync(
    'docker',
    [
      'compose',
      '-f',
      compose,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      process.env['PG_ADMIN_USER'] ?? 'postgres',
      '-d',
      process.env['PG_DATABASE'] ?? 'prometheus_it',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      statement,
    ],
    { encoding: 'utf8' },
  ).trim();
}

/** Pure half of the guard: the configured host must be local and the database an `*_it` one. */
export function assertAdminSqlTarget(host: string | undefined, database: string): void {
  if (host === undefined || !LOCAL_HOSTS.has(host)) {
    throw new Error(
      `adminSql refuses host '${host ?? '<unset>'}': superuser test SQL runs against a local container only`,
    );
  }
  if (!IT_DATABASE.test(database)) {
    throw new Error(`adminSql refuses database '${database}': the name must end in _it`);
  }
}

let verified: string | undefined;

export function adminSql(statement: string): string {
  const configured = process.env['PG_DATABASE'] ?? 'prometheus_it';
  if (verified !== configured) {
    // the guard looks at where the superuser session really lands, not only at the environment
    assertAdminSqlTarget(process.env['PG_HOST'], psql('SELECT current_database()'));
    verified = configured;
  }
  return psql(statement);
}

/**
 * One transaction of superuser statements with triggers bypassed ONLY inside it (`SET LOCAL`): the cleanup of WORM rows
 * a test had to create. `COMMIT` is reached only if every statement succeeded (`ON_ERROR_STOP`).
 */
export function adminCleanupTx(statements: readonly string[]): string {
  return adminSql(
    ['BEGIN', 'SET LOCAL session_replication_role = replica', ...statements, 'COMMIT'].join('; '),
  );
}
