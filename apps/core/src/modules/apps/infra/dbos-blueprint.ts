import { DBOS } from '@dbos-inc/dbos-sdk';
import { dbosIo, durableWorkflow } from '../../../durable/dbos.js';
import {
  toUuid,
  type DurableIo,
  type DurableKey,
  type StepRetry,
  type Uuid,
} from '../../../durable/durable-types.js';
import { durableKey } from '../../../durable/keys.js';
import type { BlueprintLiveness, BlueprintResolutionPort } from '../app/blueprint-port.js';
import type { NoticePort, NoticeRequest } from '../app/blueprint-ports.js';
import type { NoticeResult, NoticeSender } from '../app/notices.js';
import {
  DEFAULT_NOTICE_RETRY,
  DEFAULT_STEP_RETRY,
  type BlueprintOutcome,
  type BlueprintResolver,
} from '../app/resolve-blueprint.js';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { BlueprintCompileError } from '../domain/blueprint.js';

/**
 * DBOS Transact binding of WF-02 `ResolveBlueprint` and WF-07 `Notice` (ENG-T5 4.1). Workflows must be registered BEFORE
 * `launchCoreDurable`. Each durable step retries a transient failure (busy database, lost session, queue wait) with
 * exponential backoff, so the steps are written to be idempotent (compare-and-set, insert-on-conflict, dedupe keys). The
 * database lane (WF-02) and the mail lane (WF-07) have their own budgets (`DEFAULT_STEP_RETRY` / `DEFAULT_NOTICE_RETRY`).
 */
const ioWith = (retry: StepRetry): DurableIo => dbosIo(() => retry, [BlueprintCompileError]);

/** `blueprint:{application_id}:{attempt}`; only an Ops re-resolve raises the persisted attempt (TECH_CONSULT-10 M-3). */
export const blueprintWorkflowId = (applicationId: Uuid, attempt: number): DurableKey =>
  durableKey('blueprint', applicationId, attempt);

export interface BlueprintStarter extends BlueprintResolutionPort, BlueprintLiveness {}

export function registerBlueprintWorkflow(
  resolver: BlueprintResolver,
  attemptOf: (applicationId: string) => Promise<number | null>,
  retry: StepRetry = DEFAULT_STEP_RETRY,
): BlueprintStarter {
  const io = ioWith(retry);
  const wf02 = durableWorkflow(
    'WF-02.ResolveBlueprint',
    { piiFree: [BlueprintCompileError] },
    (applicationId: Uuid): Promise<BlueprintOutcome> => resolver.resolve(io, applicationId),
  );
  return {
    async start(applicationId) {
      const id = toUuid(applicationId);
      const attempt = await attemptOf(applicationId);
      if (attempt === null) return;
      // deterministic id: a second start (the post-commit call AND the WF-21 sweep) joins the same run
      await DBOS.startWorkflow(wf02, { workflowID: blueprintWorkflowId(id, attempt) })(id);
    },
    async workflowState(applicationId) {
      const attempt = await attemptOf(applicationId);
      if (attempt === null) return null;
      const status = await DBOS.getWorkflowStatus(blueprintWorkflowId(toUuid(applicationId), attempt));
      return status === null ? null : { status: status.status, createdAt: new Date(status.createdAt) };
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
  incidents: IncidentSinkPort,
  retry: StepRetry = DEFAULT_NOTICE_RETRY,
): NoticePort {
  const io = ioWith(retry);
  const wf07 = durableWorkflow(
    'WF-07.Notice',
    { piiFree: [BlueprintCompileError] },
    async (request: NoticeRequest): Promise<NoticeResult> => {
      try {
        return await io.step(`send-${request.kind}`, () => sender.send(request));
      } catch (error) {
        // the message is lost until Ops re-drives it: ONE open P1 ticket per notice key (a durable step, so a replay raises it once)
        await io.step('incident-exhausted', () =>
          incidents.raise({
            priority: 'P1',
            category: 'NOTICE_SEND_EXHAUSTED',
            dedupeKey: incidentKey('NOTICE_EXHAUSTED', request.dedupeKey),
            summary: { kind: request.kind, dedupeKey: request.dedupeKey },
          }),
        );
        throw error;
      }
    },
  );
  return {
    async send(request) {
      await DBOS.startWorkflow(wf07, { workflowID: request.dedupeKey })(request);
    },
  };
}
