import { DBOS } from '@dbos-inc/dbos-sdk';
import { dbosIo, durableWorkflow } from '../../../durable/dbos.js';
import { ExpiryNotParked } from '../app/durable-verdict.js';
import {
  toUuid,
  type DurableIo,
  type DurableKey,
  type StepRetry,
  type Uuid,
} from '../../../durable/durable-types.js';
import { durableRunKey } from '../../../durable/keys.js';
import { DEFAULT_STEP_RETRY } from '../../apps/index.js';
import type { DocumentValidationPort } from '../app/document-service.js';
import { WorkflowInterrupted, type SandboxJobPort, type SandboxStepResult } from '../app/ports.js';
import type { DocumentValidator, ValidateOutcome } from '../app/validate-document.js';
import type { RegistryHandling } from '../../requirements/index.js';

/**
 * DBOS Transact binding of WF-04 `DocumentValidate` (ENG-T5 5.2, TC-14 HIGH-3). Register BEFORE `launchCoreDurable`, then `prepare()`
 * AFTER it (a DBOS queue is a row in the system database).
 *
 * Topology: the parent `WF-04.DocumentValidate` (id `wf04:{document_id}`; the confirm route and the WF-21 sweep start it under the
 * same id, so they join one run) hands the ONLY scarce resource, the sandbox, to a child `WF-04a.SandboxJob` (id
 * `wf04-sbx:{document_id}`) on the queue `doc-sandbox` whose concurrency is the sandbox pool size (default 1; T8 raises it with the
 * pool). A burst of confirms therefore WAITS in the queue instead of exhausting retry budgets against a busy sandbox. The vision
 * model call is outside the queue. Workflow inputs are the document id (and a restart counter): no personal data.
 */
export const documentWorkflowId = (documentId: Uuid, run = 0): DurableKey =>
  durableRunKey('wf04', documentId, run);
export const sandboxWorkflowId = (documentId: Uuid, run = 0): DurableKey =>
  durableRunKey('wf04-sbx', documentId, run);

export const SANDBOX_QUEUE = 'doc-sandbox';

/**
 * The sandbox step waits long for a busy or restarting sandbox: 12 attempts, 10 s growing by 1.6 = ~48 min in total (reviewer H-2:
 * at least 30 min), instead of the ~2 min of the default budget.
 */
export const SANDBOX_STEP_RETRY: StepRetry = { maxAttempts: 12, intervalSeconds: 10, backoffRate: 1.6 };

/** Total seconds an exhausted retry schedule waits (between attempts), for the unit that pins the 30 min floor. */
export const retryBudgetSeconds = (r: StepRetry): number => {
  let total = 0;
  for (let n = 0; n < r.maxAttempts - 1; n += 1) total += r.intervalSeconds * r.backoffRate ** n;
  return total;
};

export type WorkflowState = 'NONE' | 'ACTIVE' | 'TERMINAL';

export interface DocumentWorkflowPort extends DocumentValidationPort {
  /** The run of a document: none, in flight (queued or running) or finished (success, error, cancelled). */
  workflowState(documentId: string, run?: number): Promise<WorkflowState>;
  /**
   * What the engine's own workflow table says of every run of a document (`wf04:{id}` and `wf04:{id}:r{n}`): whether any is still
   * queued or running, and the highest run number so far (0 = the original; -1 = none). The sweep derives the next run from it, not from a clock.
   */
  runsOf(documentId: string): Promise<{ readonly active: boolean; readonly highestRun: number }>;
  /** Starts a fresh run under a new id (the sweep re-drives a document whose earlier run ended without a verdict). */
  restart(documentId: string, run: number): Promise<void>;
  /**
   * Deletes the engine's records of every run of a document (the parent `wf04:{id}[:r{n}]` and the child `wf04-sbx:{id}[:r{n}]`:
   * their inputs and step outputs hold the document's hashes). Never while a run is queued or running: `ACTIVE`, nothing deleted.
   * Children are never followed (`deleteChildren` stays false), the ids are named.
   */
  purgeDocumentRecords(documentId: string): Promise<'PURGED' | 'ACTIVE'>;
  /** Registers the `doc-sandbox` queue; call once after `launchCoreDurable`. */
  prepare(): Promise<void>;
}

export interface DocumentWorkflowOptions {
  readonly retry?: StepRetry;
  readonly sandboxRetry?: StepRetry;
  /** The sandbox pool size: how many sandbox jobs run at once (default 1). */
  readonly sandboxConcurrency?: number;
}

export function registerDocumentWorkflow(
  validator: DocumentValidator,
  options: DocumentWorkflowOptions = {},
): DocumentWorkflowPort {
  const retry = options.retry ?? DEFAULT_STEP_RETRY;
  const sandboxRetry = options.sandboxRetry ?? SANDBOX_STEP_RETRY;
  const concurrency = options.sandboxConcurrency ?? 1;
  const io: DurableIo = dbosIo((name) => (name === 'sandbox-job' ? sandboxRetry : retry), [ExpiryNotParked]);
  const sandboxWf = durableWorkflow(
    'WF-04a.SandboxJob',
    { piiFree: [ExpiryNotParked] },
    (documentId: Uuid, handling: RegistryHandling): Promise<SandboxStepResult> =>
      validator.sandboxJob(io, documentId, handling),
  );
  const wf04 = durableWorkflow(
    'WF-04.DocumentValidate',
    { piiFree: [ExpiryNotParked] },
    (documentId: Uuid, run: number): Promise<ValidateOutcome> => {
      const sandbox: SandboxJobPort = {
        async run(id, handling) {
          const childId = sandboxWorkflowId(id, run);
          const handle = await DBOS.startWorkflow(sandboxWf, {
            workflowID: childId,
            queueName: SANDBOX_QUEUE,
          })(id, handling);
          try {
            return await handle.getResult();
          } catch (error) {
            // only the child's RECORDED failure (its own retries exhausted) is a statement about the document; a cancelled or
            // vanished child, or an engine fault while waiting, is an interruption and leaves the document VALIDATING for the sweep
            if ((await DBOS.getWorkflowStatus(childId))?.status === 'ERROR') throw error;
            throw new WorkflowInterrupted();
          }
        },
      };
      return validator.run(io, documentId, sandbox);
    },
  );
  const stateOf = async (workflowId: string): Promise<WorkflowState> => {
    const status = await DBOS.getWorkflowStatus(workflowId);
    if (status === null) return 'NONE';
    return ['PENDING', 'ENQUEUED', 'DELAYED'].includes(status.status) ? 'ACTIVE' : 'TERMINAL';
  };
  return {
    async start(documentId) {
      const id = toUuid(documentId);
      await DBOS.startWorkflow(wf04, { workflowID: documentWorkflowId(id) })(id, 0);
    },
    async restart(documentId, run) {
      const id = toUuid(documentId);
      await DBOS.startWorkflow(wf04, { workflowID: documentWorkflowId(id, run) })(id, run);
    },
    workflowState: (documentId, run = 0) => stateOf(documentWorkflowId(toUuid(documentId), run)),
    async runsOf(documentId) {
      const prefix = documentWorkflowId(toUuid(documentId));
      const runs = await DBOS.listWorkflows({ workflow_id_prefix: prefix });
      let highestRun = -1;
      let active = false;
      for (const w of runs) {
        const suffix = w.workflowID.slice(prefix.length);
        const m = /^:r([0-9]+)$/.exec(suffix);
        if (suffix !== '' && m === null) continue; // another workflow whose id merely starts with this prefix
        highestRun = Math.max(highestRun, m === null ? 0 : Number(m[1]));
        if (['PENDING', 'ENQUEUED', 'DELAYED'].includes(w.status)) active = true;
      }
      return { active, highestRun };
    },
    async purgeDocumentRecords(documentId) {
      const id = toUuid(documentId);
      const prefixes: string[] = [documentWorkflowId(id), sandboxWorkflowId(id)];
      const runs = (
        await Promise.all(
          prefixes.map(async (prefix) =>
            (await DBOS.listWorkflows({ workflow_id_prefix: prefix })).filter(
              (w) => w.workflowID === prefix || /^:r[0-9]+$/.test(w.workflowID.slice(prefix.length)),
            ),
          ),
        )
      ).flat();
      if (runs.some((w) => ['PENDING', 'ENQUEUED', 'DELAYED'].includes(w.status))) return 'ACTIVE';
      if (runs.length > 0)
        await DBOS.deleteWorkflows(
          runs.map((w) => w.workflowID),
          false,
        );
      return 'PURGED';
    },
    async prepare() {
      await DBOS.registerQueue(SANDBOX_QUEUE, {
        globalConcurrency: concurrency,
        onConflict: 'always_update',
      });
    },
  };
}
