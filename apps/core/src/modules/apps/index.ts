/**
 * Public API of the `apps` module (ENG-T4 §1, §5): the Stage 3 -> 4 `apps.application` stub (PAID_RESOLVING_REQ;
 * the blueprint compiler is M-B of ENG-T5, reached through `BlueprintResolutionPort`) and the data-driven `apps.due_timer` with the WF-21 sweep. Other modules register
 * their timer handlers at composition time; `apps` never imports them.
 */
export {
  DueTimerRunner,
  DEFAULT_TIMER_RETRY,
  timerBackoffMs,
  type TimerRetryPolicy,
  type DueTimer,
  type DueTimerStore,
  type NewTimer,
  type SweepOutcome,
  type TimerHandler,
  type TimerKind,
} from './app/due-timers.js';
export {
  KyselyDueTimerStore,
  SWAPPABLE_STATUSES,
  cancelTimersIn,
  closeApplicationForSwapIn,
  insertApplicationsIn,
  lockApplicationIn,
  scheduleTimerIn,
  setApplicationStatusIn,
  type ApplicationRow,
  type NewApplication,
} from './infra/kysely-apps-store.js';
export { RecordingBlueprintResolution, type BlueprintResolutionPort } from './app/blueprint-port.js';
export { readProfileSnapshotIn, type MatchedProfileSnapshot } from './infra/profile-snapshot.js';
