import { toUuid } from '../../../durable/durable-types.js';
import { durableKey } from '../../../durable/keys.js';
import type { NoticePort, BlueprintStorePort } from './blueprint-ports.js';
import type { TimerHandler, TimerKind } from './due-timers.js';
import type { PortalCheckPort } from './stage6-ports.js';

/**
 * WF-21 handlers of the application timers (ENG-T5 4.1):
 *  - `BLUEPRINT_CONSOLIDATE_3M`: the 3-minute mark of a cold order: ONE notice for the applications that are ready by now
 *    (`notice:blueprint:{order_id}`); applications that finish later are told individually by their own WF-02.
 *  - `SCENARIO_A_REMINDER_48H`: starts WF-07 `wf07:{order_item_id}:{timer_id}`, which sends only while the choice is pending.
 *  - `DEADLINE_14D` / `DEADLINE_72H` / `APP_DEADLINE`: an INFO log line until the T6 messaging layer; COPY-U1 holds no deadline
 *    copy and the spec attaches no state change to them, so nothing is sent and no status moves. A no-op unless the application
 *    is still collecting documents or ready to submit (TECH_CONSULT-12 Q4): a closed, submitted or ops-held application has no
 *    deadline to remind about. T6 carry: suppress a stale fire (now > runAt + 24 h) once these send something.
 */
export interface ApplicationTimerDeps {
  readonly store: Pick<BlueprintStorePort, 'siblings' | 'statusOf'>;
  readonly notices: NoticePort;
  readonly log: (event: Record<string, unknown>) => void;
  /** Stage 6: when composed, `PORTAL_CHECK_7D` is handled (reminder + re-arm); otherwise that kind is never claimed. */
  readonly portalCheck?: PortalCheckPort;
  readonly now?: () => Date;
}

export function applicationTimerHandlers(
  deps: ApplicationTimerDeps,
): Partial<Record<TimerKind, TimerHandler>> {
  const deadline =
    (event: string): TimerHandler =>
    async (t) => {
      const status = await deps.store.statusOf(t.targetId);
      if (status !== 'COLLECTING_DOCS' && status !== 'READY_TO_SUBMIT') return;
      deps.log({ event, severity: 'INFO', applicationId: t.targetId, runAt: t.runAt.toISOString() });
    };
  return {
    BLUEPRINT_CONSOLIDATE_3M: async (t) => {
      const state = await deps.store.siblings(toUuid(t.targetId));
      if (state.ready.length === 0) return;
      await deps.notices.send({
        kind: 'CHECKLIST_READY',
        dedupeKey: durableKey('notice:blueprint', toUuid(t.targetId)),
        applicationIds: state.ready,
      });
    },
    SCENARIO_A_REMINDER_48H: (t) =>
      deps.notices.send({
        kind: 'SCENARIO_A_REMINDER',
        dedupeKey: durableKey('wf07', toUuid(t.targetId), toUuid(t.id)),
        orderItemId: toUuid(t.targetId),
      }),
    ...(deps.portalCheck === undefined
      ? {}
      : {
          PORTAL_CHECK_7D: portalCheckHandler(deps.portalCheck, deps.notices, deps.now ?? (() => new Date())),
        }),
    DEADLINE_14D: deadline('APPLICATION_DEADLINE_14D_DUE'),
    DEADLINE_72H: deadline('APPLICATION_DEADLINE_72H_DUE'),
    APP_DEADLINE: deadline('APPLICATION_DEADLINE_REACHED'),
  };
}

/**
 * `PORTAL_CHECK_7D` (ENG-T5 5.4): while the application is submitted, reminders are on and the university sends no e-mail of its own,
 * ONE reminder per fire (workflow id = `wf07:portal-check:{application}:{timer}` = its dedupe key), then the next one 7 days on.
 * A muted / decided application fires harmlessly into nothing: no notice, no re-arm.
 */
function portalCheckHandler(port: PortalCheckPort, notices: NoticePort, now: () => Date): TimerHandler {
  return async (t) => {
    const state = await port.portalCheckState(t.targetId);
    if (state === undefined || !state.wanted) return;
    await notices.send({
      kind: 'PORTAL_CHECK_REMINDER',
      dedupeKey: durableKey('wf07:portal-check', toUuid(t.targetId), toUuid(t.id)),
      applicationId: toUuid(t.targetId),
    });
    const n = typeof t.payload['n'] === 'number' ? t.payload['n'] : 1;
    await port.rearmPortalCheck(t.targetId, n + 1, now());
  };
}
