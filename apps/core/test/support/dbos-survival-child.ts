/**
 * Child process of dbos-survival.it.ts (consult item 4 / M-A proof). Modes:
 *   dbos        the real `launchCoreDurable` (DBOS owns its pool); 50 x pg_terminate_backend on every dbos_sys backend
 *               while a workflow (DBOS.sleep + a queued step) runs; the process must survive and the workflow finish
 *   bare-pool   control (a): a bare pg.Pool WITHOUT an 'error' listener loses its idle backend -> process dies (code 1)
 *   custom-pool control (b): DBOS handed a custom `systemDatabasePool` WITHOUT a listener, same kill loop -> crash
 * Prints one JSON line `{ ok, ... }` on success; a crash is observed by the parent as a non-zero exit code.
 */
import { DBOS } from '@dbos-inc/dbos-sdk';
import { bareIdlePool, terminateBackendsOf, unlistenedPool } from '@prometheus/db/testing';
import {
  CORE_DBOS_APPLICATION_VERSION,
  launchCoreDurable,
  shutdownCoreDurable,
} from '../../src/durable/dbos.js';

const env = (n: string): string => {
  const v = process.env[n];
  if (v === undefined || v === '') throw new Error(`env ${n} missing`);
  return v;
};
const mode = process.argv[2];
const dbosUrl = `postgres://dbos_sys:${encodeURIComponent(env('DBOS_SYS_PASSWORD'))}@${env('PG_HOST')}:${env('PG_PORT')}/${env('PG_DATABASE')}?sslmode=disable`;
const adminUrl = `postgres://${encodeURIComponent(env('PG_ADMIN_USER'))}:${encodeURIComponent(env('PG_ADMIN_PASSWORD'))}@${env('PG_HOST')}:${env('PG_PORT')}/${env('PG_DATABASE')}?sslmode=disable`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const hooks = (): { uncaught: number; unhandled: number } => ({
  uncaught: process.listenerCount('uncaughtException'),
  unhandled: process.listenerCount('unhandledRejection'),
});

const killLoop = (role: string, rounds: number): Promise<number> =>
  terminateBackendsOf(adminUrl, role, rounds, 60);

const survivalWf = DBOS.registerWorkflow(
  async (): Promise<string> => {
    await DBOS.sleep(1500);
    return DBOS.runStep(() => Promise.resolve('step-ok'), { name: 'survival-step' });
  },
  { name: 'survivalWorkflow' },
);

async function runDbos(custom: boolean): Promise<void> {
  const before = hooks();
  if (custom) {
    // control (b): a pool DBOS does NOT own and nobody listens on
    const pool = unlistenedPool(dbosUrl);
    DBOS.setConfig({
      name: 'prometheus-core',
      systemDatabaseUrl: dbosUrl,
      systemDatabasePool: pool,
      systemDatabaseSchemaName: 'dbos_core',
      applicationVersion: CORE_DBOS_APPLICATION_VERSION,
      runMigrations: false,
      logLevel: 'error',
    });
    await DBOS.launch();
  } else {
    await launchCoreDurable(dbosUrl);
  }
  const queue = await DBOS.registerQueue('survival-q', { workerConcurrency: 2 });
  const handle = await DBOS.startWorkflow(survivalWf, { queueName: queue.name })();
  const killed = await killLoop('dbos_sys', 50);
  await sleep(500);
  const result = await Promise.race([handle.getResult(), sleep(30_000).then(() => 'TIMEOUT' as const)]);
  const t0 = Date.now();
  const listed = await DBOS.listWorkflows({ workflowIDs: [handle.workflowID] });
  const healthMs = Date.now() - t0;
  const after = hooks();
  await shutdownCoreDurable();
  console.log(
    JSON.stringify({
      ok: result === 'step-ok',
      result,
      status: listed[0]?.status,
      killed,
      healthMs,
      before,
      after,
    }),
  );
}

async function runBare(): Promise<void> {
  await bareIdlePool(dbosUrl); // leaves one idle backend in a pool without an error listener
  await killLoop('dbos_sys', 3);
  await sleep(1500); // an unhandled 'error' on the idle client terminates the process before this resolves
  console.log(JSON.stringify({ ok: true, survived: true }));
}

if (mode === 'dbos') await runDbos(false);
else if (mode === 'custom-pool') {
  await runDbos(true);
  await sleep(1000);
} else if (mode === 'bare-pool') await runBare();
else throw new Error(`unknown mode ${String(mode)}`);
process.exit(0);
