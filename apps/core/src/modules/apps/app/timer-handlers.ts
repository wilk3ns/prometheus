import { toUuid } from '../../../durable/durable-types.js';
import { durableKey } from '../../../durable/keys.js';
import type { IncidentSinkPort } from '../../ops/index.js';
import { incidentKey } from '../../ops/index.js';
import type { NoticePort, BlueprintStorePort } from './blueprint-ports.js';
import type { DueTimer, TimerHandler, TimerKind } from './due-timers.js';
import type { NoticeSource } from './notices.js';
import type { PortalCheckPort } from './stage6-ports.js';

const DAY_MS = 86_400_000;
/** A deadline fire later than this after its `run_at` (the sweep was down) sends no reminder: the date it names is already behind us. */
export const DEADLINE_STALE_MS = DAY_MS;

/**
 * WF-21 handlers of the application timers (ENG-T5 4.1, ENG-T6 M-A3):
 *  - `BLUEPRINT_CONSOLIDATE_3M`: the 3-minute mark of a cold order: ONE notice for the applications that are ready by now
 *    (`notice:blueprint:{order_id}`); applications that finish later are told individually by their own WF-02.
 *  - `SCENARIO_A_REMINDER_48H`: starts WF-07 `wf07:{order_item_id}:{timer_id}`, which sends only while the choice is pending.
 *  - `DEADLINE_14D` / `DEADLINE_72H` / `APP_DEADLINE`: one reminder (`msg.deadline_14d` / `msg.deadline_72h` / `msg.app_deadline`) while the
 *    application is still collecting documents or ready to submit (TECH_CONSULT-12 Q4); a fire more than 24 h late sends nothing. The
 *    `APP_DEADLINE` fire is a BREACH: P0 `DEADLINE_BREACH`, even when late (the application is still unsubmitted).
 *  - `BLUEPRINT_COLD_ESCALATE`: WF-02 still has no checklist 30 minutes after it first waited on a cold Wiki: P1 `WIKI_COLD_STALL`.
 *  - `PORTAL_CHECK_7D`: see {@link portalCheckHandler}.
 */
export interface ApplicationTimerDeps {
  readonly store: Pick<BlueprintStorePort, 'siblings' | 'statusOf'>;
  readonly notices: NoticePort;
  readonly facts: Pick<NoticeSource, 'application'>;
  readonly incidents: IncidentSinkPort;
  readonly log: (event: Record<string, unknown>) => void;
  /** Stage 6: when composed, `PORTAL_CHECK_7D` is handled (reminder + re-arm); otherwise that kind is never claimed. */
  readonly portalCheck?: PortalCheckPort;
  /** Pushes the reminder with its 1-tap mute button to the applicant's Telegram chat (`false`: not linked). Best effort. */
  readonly pushPortalCheck?: (input: PortalCheckPush) => Promise<boolean>;
  readonly now?: () => Date;
}

export interface PortalCheckPush {
  readonly applicantId: string;
  readonly applicationId: string;
  readonly locale: 'az' | 'ru' | 'en';
  readonly universityName: string;
  readonly portalUrl: string;
}

export function applicationTimerHandlers(
  deps: ApplicationTimerDeps,
): Partial<Record<TimerKind, TimerHandler>> {
  const now = deps.now ?? (() => new Date());
  const unsubmitted = async (applicationId: string): Promise<boolean> => {
    const status = await deps.store.statusOf(applicationId);
    return status === 'COLLECTING_DOCS' || status === 'READY_TO_SUBMIT';
  };
  const late = (t: DueTimer): boolean => now().getTime() > t.runAt.getTime() + DEADLINE_STALE_MS;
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
      : { PORTAL_CHECK_7D: portalCheckHandler(deps.portalCheck, deps, now) }),
    DEADLINE_14D: async (t) => {
      if (!(await unsubmitted(t.targetId)) || late(t)) return;
      await deps.notices.send({
        kind: 'DEADLINE',
        which: '14D',
        dedupeKey: durableKey('wf07:deadline-14d', toUuid(t.targetId)),
        applicationId: toUuid(t.targetId),
      });
    },
    DEADLINE_72H: async (t) => {
      if (!(await unsubmitted(t.targetId)) || late(t)) return;
      await deps.notices.send({
        kind: 'DEADLINE',
        which: '72H',
        dedupeKey: durableKey('wf07:deadline-72h', toUuid(t.targetId)),
        applicationId: toUuid(t.targetId),
      });
    },
    APP_DEADLINE: async (t) => {
      if (!(await unsubmitted(t.targetId))) return;
      const data = await deps.facts.application(t.targetId);
      if (data === null) return;
      await deps.incidents.raise({
        priority: 'P0',
        category: 'DEADLINE_BREACH',
        dedupeKey: incidentKey('deadline-breach', t.targetId),
        applicantId: data.applicantId,
        summary: { applicationId: t.targetId, missingMandatory: data.missingMandatory },
      });
      if (late(t)) return;
      await deps.notices.send({
        kind: 'DEADLINE',
        which: 'APP',
        dedupeKey: durableKey('wf07:deadline-app', toUuid(t.targetId)),
        applicationId: toUuid(t.targetId),
      });
    },
    BLUEPRINT_COLD_ESCALATE: async (t) => {
      const status = await deps.store.statusOf(t.targetId);
      if (status !== 'PAID_RESOLVING_REQ' && status !== 'OPS_REVIEW_REQ') return;
      const data = await deps.facts.application(t.targetId);
      if (data === null) return;
      await deps.incidents.raise({
        priority: 'P1',
        category: 'WIKI_COLD_STALL',
        dedupeKey: incidentKey('wiki-cold-stall', t.targetId),
        applicantId: data.applicantId,
        summary: { applicationId: t.targetId, status },
      });
    },
  };
}

/**
 * `PORTAL_CHECK_7D` (ENG-T5 5.4): while the application is submitted, reminders are on and the university sends no e-mail of its own,
 * ONE reminder per fire (workflow id = `wf07:portal-check:{application}:{timer}` = its dedupe key), then the next one 7 days on.
 * A muted / decided application fires harmlessly into nothing: no notice, no re-arm. The reminder also goes to a linked Telegram chat with
 * the 1-tap mute button, once per fire (best effort: a failed push is logged; a retried fire never pushes twice).
 */
function portalCheckHandler(
  port: PortalCheckPort,
  deps: ApplicationTimerDeps,
  now: () => Date,
): TimerHandler {
  return async (t) => {
    const state = await port.portalCheckState(t.targetId);
    if (state === undefined || !state.wanted) return;
    await deps.notices.send({
      kind: 'PORTAL_CHECK_REMINDER',
      dedupeKey: durableKey('wf07:portal-check', toUuid(t.targetId), toUuid(t.id)),
      applicationId: toUuid(t.targetId),
    });
    // the re-arm is the once-only marker of the Telegram push: a retry after a crash finds reminder n+1 already armed and does not push again
    // (the e-mail above is idempotent by its own key). The push is the LAST step and best effort: it can neither fail the fire nor repeat.
    const n = typeof t.payload['n'] === 'number' ? t.payload['n'] : 1;
    const armed = await port.rearmPortalCheck(t.targetId, n + 1, now());
    if (!armed || deps.pushPortalCheck === undefined) return;
    try {
      const data = await deps.facts.application(t.targetId);
      if (data !== null)
        await deps.pushPortalCheck({
          applicantId: data.applicantId,
          applicationId: t.targetId,
          locale: data.recipient.language,
          universityName: data.universityName,
          portalUrl: data.portalUrl ?? '',
        });
    } catch (error) {
      deps.log({
        event: 'PORTAL_CHECK_PUSH_FAILED',
        severity: 'P2',
        applicationId: t.targetId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };
}
