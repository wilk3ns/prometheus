/**
 * Child process of dbos-wf02-replay.it.ts (TC-18 6.3, M-6 remainder): the WF-04 re-drive decision against the REAL engine's workflow table.
 * A run `wf04:{id}:r1` (started "45 minutes ago" in the old clock-window model) is still PENDING. Prints the NEW decision (`planRedrive`
 * over `runsOf`) and the OLD sweep's decision (the clock-bucket probe of d3b78e4^, reproduced verbatim as the CONTROL).
 */
import { randomUUID } from 'node:crypto';
import { DBOS } from '@dbos-inc/dbos-sdk';
import { launchCoreDurable, shutdownCoreDurable } from '../../src/durable/dbos.js';
import { toUuid } from '../../src/durable/durable-types.js';
import { MAX_REDRIVES, planRedrive } from '../../src/modules/vault/app/redrive-plan.js';
import {
  documentWorkflowId,
  registerDocumentWorkflow,
  sandboxWorkflowId,
} from '../../src/modules/vault/infra/dbos-validate.js';
import { build, sandboxOk } from './wf04-fakes.js';

const env = (n: string): string => {
  const v = process.env[n];
  if (v === undefined || v === '') throw new Error(`env ${n} missing`);
  return v;
};
const dbosUrl = `postgres://dbos_sys:${encodeURIComponent(env('DBOS_SYS_PASSWORD'))}@${env('PG_HOST')}:${env('PG_PORT')}/${env('PG_DATABASE')}?sslmode=disable`;

/** a sandbox that never answers within the test: the run stays PENDING */
const world = build({
  sandboxRun: () => new Promise((resolve) => setTimeout(() => resolve(sandboxOk()), 120_000)),
});
const port = registerDocumentWorkflow(world.validator, { sandboxConcurrency: 1 });
await launchCoreDurable(dbosUrl);
await port.prepare();

const documentId = toUuid(randomUUID());
await port.restart(documentId, 1);
await new Promise((r) => setTimeout(r, 1500));

const newPlan = planRedrive(await port.runsOf(documentId), MAX_REDRIVES);

// CONTROL: the sweep as it was before TC-18 6.3 (composition/vault.ts at d3b78e4^)
const RESTART_BUCKET_MS = 10 * 60_000;
const run = Math.floor(Date.now() / RESTART_BUCKET_MS) + 1;
const states = await Promise.all([0, run, run - 1, run - 2].map((r) => port.workflowState(documentId, r)));
const oldWouldRestart = !states.includes('ACTIVE') && states[1] === 'NONE';

await DBOS.cancelWorkflow(documentWorkflowId(documentId, 1));
await DBOS.cancelWorkflow(sandboxWorkflowId(documentId, 1));
const afterCancel = planRedrive(await port.runsOf(documentId), MAX_REDRIVES);
await shutdownCoreDurable();
console.log(JSON.stringify({ newPlan, oldStates: states, oldWouldRestart, afterCancel }));
process.exit(0);
