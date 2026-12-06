import type { BlueprintResolutionPort } from './app/blueprint-port.js';
import type { BlueprintSweepOutcome } from './app/blueprint-sweep.js';
import type { TimerHandler, TimerKind } from './app/due-timers.js';

/**
 * Public API of the `apps` module (ENG-T4 §1, §5): the Stage 3 -> 4 `apps.application` stub (PAID_RESOLVING_REQ;
 * the WF-02 blueprint compiler reached through `BlueprintResolutionPort`) and the data-driven `apps.due_timer` with the WF-21 sweep. Other modules register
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
  lockApplicationForPackIn,
  scheduleTimerIn,
  setApplicationStatusIn,
  type ApplicationRow,
  type PackLock,
  type NewApplication,
} from './infra/kysely-apps-store.js';
export { type BlueprintResolutionPort } from './app/blueprint-port.js';
export {
  BlueprintResolver,
  DEFAULT_BLUEPRINT_TUNING,
  DEFAULT_NOTICE_RETRY,
  DEFAULT_STEP_RETRY,
  blueprintCacheKey,
  withTuningDefaults,
  type BlueprintOutcome,
  type BlueprintTuning,
  type DurableIo,
  type StepRetry,
} from './app/resolve-blueprint.js';
export type {
  ApplicationFacts,
  ApplyOutcome,
  BlueprintStorePort,
  BlueprintWikiPort,
  ConsolidatedCancel,
  OpsReviewMove,
  NoticePort,
  NoticeRequest,
  OrderSiblingState,
  ResolvedRefs,
} from './app/blueprint-ports.js';
export { NoticeSender, type NoticeSource } from './app/notices.js';
export { applicationTimerHandlers } from './app/timer-handlers.js';
export { reasonLabel } from './app/reason-label.js';
export {
  BlueprintRestartSweep,
  BLUEPRINT_DEAD_GRACE_MS,
  BLUEPRINT_RESTART_AFTER_MS,
  type BlueprintSweepOutcome,
} from './app/blueprint-sweep.js';
export { KyselyBlueprintStore } from './infra/kysely-blueprint-store.js';
export { KyselyBlueprintWiki } from './infra/kysely-blueprint-wiki.js';
export { KyselyNoticeSource } from './infra/kysely-notice-source.js';
export {
  blueprintWorkflowId,
  registerBlueprintWorkflow,
  registerNoticeWorkflow,
  type BlueprintStarter,
} from './infra/dbos-blueprint.js';
export {
  compileBlueprint,
  checklistFor,
  extractDocuments,
  type BlueprintArtifact,
  type BlueprintPayload,
  type BlueprintSources,
  type NodeRef,
} from './domain/blueprint.js';
export {
  strictest,
  strictestOf,
  DocumentConstraints,
  isSatisfiable,
  tightens,
} from './domain/constraints.js';

/** What the composition root receives from the apps module: the WF-02 starter, the WF-21 handlers and the restart sweep. */
export interface AppsWiring {
  readonly blueprint: BlueprintResolutionPort;
  readonly timerHandlers: Partial<Record<TimerKind, TimerHandler>>;
  readonly restartSweep: () => Promise<BlueprintSweepOutcome>;
  /** WF-21: deletes `apps.wiki_verify_request` rows older than 7 days. */
  readonly pruneVerifyRequests: () => Promise<{ readonly pruned: number }>;
}
export {
  type EnterScenarioAInput,
  type EnterScenarioAResult,
  type IneligibilityPort,
  type ScenarioAStaleReason,
} from './app/ineligibility-port.js';
export { readProfileSnapshotIn } from './infra/profile-snapshot.js';
export { projectExams, type MatchedProfileSnapshot, type SnapshotExam } from './domain/profile-snapshot.js';
