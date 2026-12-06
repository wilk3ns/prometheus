import { DBOS } from '@dbos-inc/dbos-sdk';
import type { BlueprintResolutionPort } from '../app/blueprint-port.js';
import type { NoticePort, NoticeRequest } from '../app/blueprint-ports.js';
import type { NoticeSender } from '../app/notices.js';
import type { BlueprintOutcome, BlueprintResolver, DurableIo } from '../app/resolve-blueprint.js';

/**
 * DBOS Transact binding of WF-02 `ResolveBlueprint` and WF-07 `Notice` (ENG-T5 4.1). Workflows must be registered BEFORE
 * `launchCoreDurable`. Each durable step retries a transient failure (busy database, lost session, queue wait) with
 * exponential backoff, so the steps are written to be idempotent (compare-and-set, insert-on-conflict, dedupe keys).
 */
const STEP_RETRY = { retriesAllowed: true, maxAttempts: 5, intervalSeconds: 1, backoffRate: 2 } as const;

const dbosIo: DurableIo = {
  step: <T>(name: string, fn: () => Promise<T>): Promise<T> => DBOS.runStep(fn, { name, ...STEP_RETRY }),
  sleep: (ms) => DBOS.sleep(ms),
};

/** `blueprint:{application_id}:{attempt}`; only an Ops re-resolve raises the persisted attempt (TECH_CONSULT-10 M-3). */
export const blueprintWorkflowId = (applicationId: string, attempt: number): string =>
  `blueprint:${applicationId}:${attempt}`;

export interface BlueprintStarter extends BlueprintResolutionPort {
  /** Does a `dbos_core` workflow row exist for this application's current attempt? (WF-21 restart sweep.) */
  hasWorkflow(applicationId: string): Promise<boolean>;
}

export function registerBlueprintWorkflow(
  resolver: BlueprintResolver,
  attemptOf: (applicationId: string) => Promise<number | null>,
): BlueprintStarter {
  const wf02 = DBOS.registerWorkflow(
    (applicationId: string): Promise<BlueprintOutcome> => resolver.resolve(dbosIo, applicationId),
    { name: 'WF-02.ResolveBlueprint' },
  );
  return {
    async start(applicationId) {
      const attempt = await attemptOf(applicationId);
      if (attempt === null) return;
      // deterministic id: a second start (the post-commit call AND the WF-21 sweep) joins the same run
      await DBOS.startWorkflow(wf02, { workflowID: blueprintWorkflowId(applicationId, attempt) })(
        applicationId,
      );
    },
    async hasWorkflow(applicationId) {
      const attempt = await attemptOf(applicationId);
      if (attempt === null) return true; // nothing to start
      return (await DBOS.getWorkflowStatus(blueprintWorkflowId(applicationId, attempt))) !== null;
    },
  };
}

/** WF-07: the workflow id IS the request's dedupe key, so a replay or a second sender joins the one run. */
export function registerNoticeWorkflow(sender: NoticeSender): NoticePort {
  const wf07 = DBOS.registerWorkflow(
    async (request: NoticeRequest): Promise<string> =>
      dbosIo.step(`send-${request.kind}`, () => sender.send(request)),
    { name: 'WF-07.Notice' },
  );
  return {
    async send(request) {
      await DBOS.startWorkflow(wf07, { workflowID: request.dedupeKey })(request);
    },
  };
}
