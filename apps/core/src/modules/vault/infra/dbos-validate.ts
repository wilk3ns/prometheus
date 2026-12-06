import { DBOS } from '@dbos-inc/dbos-sdk';
import { DEFAULT_STEP_RETRY, type DurableIo, type StepRetry } from '../../apps/index.js';
import type { DocumentValidationPort } from '../app/document-service.js';
import type { DocumentValidator, ValidateOutcome } from '../app/validate-document.js';

/**
 * DBOS Transact binding of WF-04 `DocumentValidate` (ENG-T5 5.2). Register BEFORE `launchCoreDurable`. The workflow id is
 * `wf04:{document_id}`: the confirm route and the WF-21 restart sweep start it under the same id, so they join one run. Each
 * step retries a transient failure (a busy sandbox answers 503 `Retry-After: 1`) with exponential backoff.
 */
export const documentWorkflowId = (documentId: string): string => `wf04:${documentId}`;

export interface DocumentWorkflowPort extends DocumentValidationPort {
  /** Does a run exist for this document? (WF-21 restart sweep.) */
  hasWorkflow(documentId: string): Promise<boolean>;
}

export function registerDocumentWorkflow(
  validator: DocumentValidator,
  retry: StepRetry = DEFAULT_STEP_RETRY,
): DocumentWorkflowPort {
  const io: DurableIo = {
    step: <T>(name: string, fn: () => Promise<T>): Promise<T> =>
      DBOS.runStep(fn, {
        name,
        retriesAllowed: true,
        maxAttempts: retry.maxAttempts,
        intervalSeconds: retry.intervalSeconds,
        backoffRate: retry.backoffRate,
      }),
    sleep: (ms) => DBOS.sleep(ms),
  };
  const wf04 = DBOS.registerWorkflow(
    (documentId: string): Promise<ValidateOutcome> => validator.run(io, documentId),
    { name: 'WF-04.DocumentValidate' },
  );
  return {
    async start(documentId) {
      await DBOS.startWorkflow(wf04, { workflowID: documentWorkflowId(documentId) })(documentId);
    },
    async hasWorkflow(documentId) {
      return (await DBOS.getWorkflowStatus(documentWorkflowId(documentId))) !== null;
    },
  };
}
