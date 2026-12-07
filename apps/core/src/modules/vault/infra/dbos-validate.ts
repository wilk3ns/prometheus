import { DBOS, Error as DBOSErrors } from '@dbos-inc/dbos-sdk';
import { DEFAULT_STEP_RETRY, type DurableIo, type StepRetry } from '../../apps/index.js';
import type { DocumentValidationPort } from '../app/document-service.js';
import { WorkflowInterrupted, type SandboxJobPort, type SandboxStepResult } from '../app/ports.js';
import type { DocumentValidator, ValidateOutcome } from '../app/validate-document.js';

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
export const documentWorkflowId = (documentId: string, run = 0): string =>
  run === 0 ? `wf04:${documentId}` : `wf04:${documentId}:r${run}`;
export const sandboxWorkflowId = (documentId: string, run = 0): string =>
  run === 0 ? `wf04-sbx:${documentId}` : `wf04-sbx:${documentId}:r${run}`;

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
  /** Starts a fresh run under a new id (the sweep re-drives a document whose earlier run ended without a verdict). */
  restart(documentId: string, run: number): Promise<void>;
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
  const io: DurableIo = {
    step: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      const r = name === 'sandbox-job' ? sandboxRetry : retry;
      try {
        return await DBOS.runStep(fn, {
          name,
          retriesAllowed: true,
          maxAttempts: r.maxAttempts,
          intervalSeconds: r.intervalSeconds,
          backoffRate: r.backoffRate,
        });
      } catch (error) {
        // the step's own failure after every retry surfaces as the last error of the step (a pipeline failure: terminal verdict);
        // anything else the engine throws (cancel, shutdown, a checkpoint it could not write) is an INTERRUPTION
        if (error instanceof DBOSErrors.DBOSMaxStepRetriesError) throw error.errors.at(-1) ?? error;
        throw new WorkflowInterrupted(error instanceof Error ? error.message : 'durable engine interrupted', {
          cause: error,
        });
      }
    },
    sleep: (ms) => DBOS.sleep(ms),
  };
  const sandboxWf = DBOS.registerWorkflow(
    (documentId: string): Promise<SandboxStepResult> => validator.sandboxJob(io, documentId),
    { name: 'WF-04a.SandboxJob' },
  );
  const wf04 = DBOS.registerWorkflow(
    (documentId: string, run: number): Promise<ValidateOutcome> => {
      const sandbox: SandboxJobPort = {
        async run(id) {
          const childId = sandboxWorkflowId(id, run);
          const handle = await DBOS.startWorkflow(sandboxWf, {
            workflowID: childId,
            queueName: SANDBOX_QUEUE,
          })(id);
          try {
            return await handle.getResult();
          } catch (error) {
            // only the child's RECORDED failure (its own retries exhausted) is a statement about the document; a cancelled or
            // vanished child, or an engine fault while waiting, is an interruption and leaves the document VALIDATING for the sweep
            if ((await DBOS.getWorkflowStatus(childId))?.status === 'ERROR') throw error;
            throw new WorkflowInterrupted(
              error instanceof Error ? error.message : 'sandbox job interrupted',
              {
                cause: error,
              },
            );
          }
        },
      };
      return validator.run(io, documentId, sandbox);
    },
    { name: 'WF-04.DocumentValidate' },
  );
  const stateOf = async (workflowId: string): Promise<WorkflowState> => {
    const status = await DBOS.getWorkflowStatus(workflowId);
    if (status === null) return 'NONE';
    return ['PENDING', 'ENQUEUED', 'DELAYED'].includes(status.status) ? 'ACTIVE' : 'TERMINAL';
  };
  return {
    async start(documentId) {
      await DBOS.startWorkflow(wf04, { workflowID: documentWorkflowId(documentId) })(documentId, 0);
    },
    async restart(documentId, run) {
      await DBOS.startWorkflow(wf04, { workflowID: documentWorkflowId(documentId, run) })(documentId, run);
    },
    workflowState: (documentId, run = 0) => stateOf(documentWorkflowId(documentId, run)),
    async prepare() {
      await DBOS.registerQueue(SANDBOX_QUEUE, {
        globalConcurrency: concurrency,
        onConflict: 'always_update',
      });
    },
  };
}
