/**
 * Child process of dbos-error-sanitation.it.ts (reviewer H-3, TC-18 1.2.3): the REAL engine and the REAL `dbosIo` funnel. Each run is one
 * workflow whose step throws an error carrying a canary e-mail. Kinds:
 *   LEAK        a plain Error with the canary in its message (retried twice: the DBOSMaxStepRetriesError path)
 *   SQLSTATE    an error with a SQLSTATE `code` and the canary in its message
 *   REGISTERED  a constant-message class from the PII-free registry (passes unchanged)
 *   RAW         CONTROL: the same throw through a bare `DBOS.runStep` (the funnel bypassed): the canary IS recorded
 * Prints one JSON line `{ canary, runs: [{ kind, workflowId, name, message, sqlState }] }`.
 */
import { DBOS } from '@dbos-inc/dbos-sdk';
import { dbosIo, durableWorkflow, launchCoreDurable, shutdownCoreDurable } from '../../src/durable/dbos.js';
import { DurableStepFailed } from '../../src/durable/errors.js';

const env = (n: string): string => {
  const v = process.env[n];
  if (v === undefined || v === '') throw new Error(`env ${n} missing`);
  return v;
};
const dbosUrl = `postgres://dbos_sys:${encodeURIComponent(env('DBOS_SYS_PASSWORD'))}@${env('PG_HOST')}:${env('PG_PORT')}/${env('PG_DATABASE')}?sslmode=disable`;
const CANARY = `canary.sanitize.${Date.now()}@example.test`;

class RegisteredConstant extends Error {
  override readonly name = 'RegisteredConstant';
  constructor() {
    super('a constant message of the PII-free registry');
  }
}

type Kind = 'LEAK' | 'SQLSTATE' | 'REGISTERED' | 'RAW';
const io = dbosIo(() => ({ maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 }), [RegisteredConstant]);

const sanitationWf = durableWorkflow('SanitationProbe', async (kind: Kind): Promise<'UNREACHED'> => {
  if (kind === 'RAW')
    return DBOS.runStep(() => Promise.reject(new Error(`raw failure for ${CANARY}`)), { name: 'raw-leak' });
  return io.step('probe', (): Promise<'UNREACHED'> => {
    if (kind === 'REGISTERED') return Promise.reject(new RegisteredConstant());
    if (kind === 'SQLSTATE')
      return Promise.reject(Object.assign(new Error(`duplicate key for ${CANARY}`), { code: '23505' }));
    return Promise.reject(new Error(`failure for ${CANARY}`));
  });
});

await launchCoreDurable(dbosUrl);
const runs: Array<Record<string, unknown>> = [];
for (const kind of ['LEAK', 'SQLSTATE', 'REGISTERED', 'RAW'] as const) {
  const handle = await DBOS.startWorkflow(sanitationWf)(kind);
  try {
    await handle.getResult();
    runs.push({ kind, workflowId: handle.workflowID, name: 'NO_ERROR' });
  } catch (error) {
    const e = error instanceof Error ? error : new Error('non-error');
    runs.push({
      kind,
      workflowId: handle.workflowID,
      name: e.name,
      message: e.message,
      sqlState: e instanceof DurableStepFailed ? e.sqlState : null,
    });
  }
}
await shutdownCoreDurable();
console.log(JSON.stringify({ canary: CANARY, runs }));
process.exit(0);
