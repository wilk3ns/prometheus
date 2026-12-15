// The one guard every scratch-database writer of the browser suite runs first (smoke:t7, support/scratch-db.ts): a `prometheus_<name>_it`
// name that is not the shared `prometheus_it`, on a LOCAL Postgres (PG_HOST loopback) under the local infra profile. A shell with a remote
// PG_HOST and admin credentials exported can then never reset, seed or drop a database anywhere but this machine.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

export function assertLocalScratch(
  database: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (database === undefined || !/^prometheus_[a-z0-9_]+_it$/.test(database) || database === 'prometheus_it')
    throw new Error('a scratch prometheus_<name>_it database is required (never prometheus / prometheus_it)');
  if (!LOOPBACK.has(env['PG_HOST'] ?? ''))
    throw new Error(`refusing a scratch database on PG_HOST=${env['PG_HOST'] ?? '(unset)'}: loopback only`);
  if (env['INFRA_PROFILE'] !== 'local')
    throw new Error(
      `refusing a scratch database with INFRA_PROFILE=${env['INFRA_PROFILE'] ?? '(unset)'}: local only`,
    );
  return database;
}
