import { DBOS } from '@dbos-inc/dbos-sdk';
import type { BlueprintResolutionPort } from '../app/blueprint-port.js';
import type { NoticePort, NoticeRequest } from '../app/blueprint-ports.js';
import type { NoticeSender } from '../app/notices.js';
import {
  DEFAULT_NOTICE_RETRY,
  DEFAULT_STEP_RETRY,
  type BlueprintOutcome,
  type BlueprintResolver,
  type DurableIo,
  type StepRetry,
} from '../app/resolve-blueprint.js';

/**
 * DBOS Transact binding of WF-02 `ResolveBlueprint` and WF-07 `Notice` (ENG-T5 4.1). Workflows must be registered BEFORE
 * `launchCoreDurable`. Each durable step retries a transient failure (busy database, lost session, queue wait) with
 * exponential backoff, so the steps are written to be idempotent (compare-and-set, insert-on-conflict, dedupe keys). The
 * database lane (WF-02) and the mail lane (WF-07) have their own budgets (`DEFAULT_STEP_RETRY` / `DEFAULT_NOTICE_RETRY`).
 */
const ioWith = (retry: StepRetry): DurableIo => ({
  step: <T>(name: string, fn: () => Promise<T>): Promise<T> =>
    DBOS.runStep(fn, {
      name,
      retriesAllowed: true,
      maxAttempts: retry.maxAttempts,
      intervalSeconds: retry.intervalSeconds,
      backoffRate: retry.backoffRate,
    }),
  sleep: (ms) => DBOS.sleep(ms),
});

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
  retry: StepRetry = DEFAULT_STEP_RETRY,
): BlueprintStarter {
  const io = ioWith(retry);
  const wf02 = DBOS.registerWorkflow(
    (applicationId: string): Promise<BlueprintOutcome> => resolver.resolve(io, applicationId),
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

/**
 * WF-07: the workflow id IS the request's dedupe key, so a replay or a second sender joins the one run. When the mail budget
 * is spent the notice is LOST until Ops re-drives it (the finished run blocks a resend under the same key): that is a P1
 * `NOTICE_SEND_EXHAUSTED` carrying the key, and the run ends in ERROR so it stays findable. The re-drive tool is T7.
 */
export function registerNoticeWorkflow(
  sender: NoticeSender,
  log: (event: Record<string, unknown>) => void,
  retry: StepRetry = DEFAULT_NOTICE_RETRY,
): NoticePort {
  const io = ioWith(retry);
  const wf07 = DBOS.registerWorkflow(
    async (request: NoticeRequest): Promise<string> => {
      try {
        return await io.step(`send-${request.kind}`, () => sender.send(request));
      } catch (error) {
        log({
          event: 'NOTICE_SEND_EXHAUSTED',
          severity: 'P1',
          kind: request.kind,
          dedupeKey: request.dedupeKey,
          error: error instanceof Error ? error.name : 'unknown',
        });
        throw error;
      }
    },
    { name: 'WF-07.Notice' },
  );
  return {
    async send(request) {
      await DBOS.startWorkflow(wf07, { workflowID: request.dedupeKey })(request);
    },
  };
}
