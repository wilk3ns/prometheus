// Child process of lost-connection.it.ts: terminates its own database backends from an admin connection while the
// pool is idle / mid-transaction, then reports whether the process survived. It must NOT register an
// `uncaughtException` or `unhandledRejection` hook (a hook that swallows errors would hide exactly the bug under test).
import { sql, Kysely, PostgresDialect } from 'kysely';
import { itConnection } from '../it-env.js';
import type * as FactoryModule from '../../src/factory.js';
import type * as TxModule from '../../src/tx.js';

const mode = process.argv[2] ?? 'idle';
const factoryModule = process.env['FACTORY_MODULE'] ?? '../../src/factory.js';
const txModule = '../../src/tx.js';

const factory = (await import(factoryModule)) as typeof FactoryModule;
const options = itConnection('app_core');
const appName = `f1-child-${process.pid}`;

async function terminateBackends(): Promise<number> {
  const adminPool = factory.createPool({
    ...options,
    user: process.env['PG_ADMIN_USER'] ?? 'postgres',
    password: process.env['PG_ADMIN_PASSWORD'] ?? 'postgres_dev',
    applicationName: 'f1-admin',
    maxConnections: 1,
  });
  const admin = new Kysely({ dialect: new PostgresDialect({ pool: adminPool }) });
  try {
    const r = await sql<{ n: number }>`
      SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity
       WHERE application_name = ${appName} AND pid <> pg_backend_pid()`.execute(admin);
    return r.rows[0]?.n ?? 0;
  } finally {
    await admin.destroy();
  }
}

const db = await factory.connectAs('app_core', { ...options, applicationName: appName });
let outcome = 'none';
if (mode === 'idle') {
  // the pool holds one idle client from the role check
  const killed = await terminateBackends();
  await new Promise((r) => setTimeout(r, 400));
  outcome = `killed=${killed}`;
} else if (mode === 'active') {
  const { runTx } = (await import(txModule)) as typeof TxModule;
  const pending = runTx(db, 'DEFAULT', async (trx) => {
    await sql`SELECT pg_sleep(5)`.execute(trx);
  }).then(
    () => 'completed',
    (e: unknown) => (e instanceof Error ? e.name : 'unknown'),
  );
  await new Promise((r) => setTimeout(r, 300));
  const killed = await terminateBackends();
  outcome = `killed=${killed};tx=${await pending}`;
}
// the pool must still serve queries on a fresh connection
const alive = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(db).then(
  (r) => r.rows[0]?.ok === 1,
  () => false,
);
console.log(JSON.stringify({ mode, outcome, alive }));
await db.destroy();
