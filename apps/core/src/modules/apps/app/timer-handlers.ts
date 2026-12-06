import type { NoticePort, BlueprintStorePort } from './blueprint-ports.js';
import type { TimerHandler, TimerKind } from './due-timers.js';

/**
 * WF-21 handlers of the application timers (ENG-T5 4.1):
 *  - `BLUEPRINT_CONSOLIDATE_3M`: the 3-minute mark of a cold order: ONE notice for the applications that are ready by now
 *    (`notice:blueprint:{order_id}`); applications that finish later are told individually by their own WF-02.
 *  - `SCENARIO_A_REMINDER_48H`: starts WF-07 `wf07:{order_item_id}:{timer_id}`, which sends only while the choice is pending.
 *  - `DEADLINE_14D` / `DEADLINE_72H` / `APP_DEADLINE`: a structured log line (P2) until the T6 messaging layer; COPY-U1 holds
 *    no deadline copy and the spec attaches no state change to them, so nothing is sent and no status moves.
 */
export interface ApplicationTimerDeps {
  readonly store: Pick<BlueprintStorePort, 'siblings'>;
  readonly notices: NoticePort;
  readonly log: (event: Record<string, unknown>) => void;
}

export function applicationTimerHandlers(
  deps: ApplicationTimerDeps,
): Partial<Record<TimerKind, TimerHandler>> {
  const deadline =
    (event: string): TimerHandler =>
    (t) => {
      deps.log({ event, severity: 'P2', applicationId: t.targetId, runAt: t.runAt.toISOString() });
      return Promise.resolve();
    };
  return {
    BLUEPRINT_CONSOLIDATE_3M: async (t) => {
      const state = await deps.store.siblings(t.targetId);
      if (state.ready.length === 0) return;
      await deps.notices.send({
        kind: 'CHECKLIST_READY',
        dedupeKey: `notice:blueprint:${t.targetId}`,
        applicationIds: state.ready,
      });
    },
    SCENARIO_A_REMINDER_48H: (t) =>
      deps.notices.send({
        kind: 'SCENARIO_A_REMINDER',
        dedupeKey: `wf07:${t.targetId}:${t.id}`,
        orderItemId: t.targetId,
      }),
    DEADLINE_14D: deadline('APPLICATION_DEADLINE_14D_DUE'),
    DEADLINE_72H: deadline('APPLICATION_DEADLINE_72H_DUE'),
    APP_DEADLINE: deadline('APPLICATION_DEADLINE_REACHED'),
  };
}
