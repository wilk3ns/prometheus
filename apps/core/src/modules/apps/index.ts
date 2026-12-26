import type { BlueprintResolutionPort } from './app/blueprint-port.js';
import type { BlueprintSweepOutcome } from './app/blueprint-sweep.js';
import type { NoticePort } from './app/blueprint-ports.js';
import type { CorrectionService } from './app/correction-service.js';
import type { Stage6Service } from './app/stage6-service.js';
import type { TimerHandler, TimerKind } from './app/due-timers.js';

/**
 * Public API of the `apps` module (ENG-T4 §1, §5): the Stage 3 -> 4 `apps.application` stub (PAID_RESOLVING_REQ;
 * the WF-02 blueprint compiler reached through `BlueprintResolutionPort`) and the data-driven `apps.due_timer` with the WF-21 sweep. Other modules register
 * their timer handlers at composition time; `apps` never imports them.
 */
export {
  RETENTION_ACCEPTED_DAYS,
  RETENTION_OTHER_DAYS,
  retentionPurgeAfter,
  undecidedPurgeAfter,
  type UndecidedFacts,
  CLOSED_STATUSES,
  FINAL_OUTCOMES,
  type DecisionFacts,
} from './domain/retention.js';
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
  cancelTimersForTargetsIn,
  closeApplicationForSwapIn,
  insertApplicationsIn,
  pullTimersForwardIn,
  lockApplicationIn,
  markApplicationIneligibleIn,
  lockApplicationForPackIn,
  scheduleTimerIn,
  scheduleTimersIn,
  setApplicationStatusIn,
  type ApplicationRow,
  type PackLock,
  type NewApplication,
} from './infra/kysely-apps-store.js';
export type { MaterialBaselinePort } from './app/material-change-port.js';
export type { ResolutionEventsPort } from './app/resolution-events-port.js';
export {
  materialChangeOf,
  type MaterialBaseline,
  type MaterialChange,
  type MaterialReason,
} from './domain/material-change.js';
export type { CommerceFacing } from './app/commerce-facing.js';
export type {
  BlueprintLiveness,
  BlueprintResolutionPort,
  BlueprintWorkflowState,
} from './app/blueprint-port.js';
export {
  BlueprintResolver,
  DEFAULT_BLUEPRINT_TUNING,
  DEFAULT_NOTICE_RETRY,
  DEFAULT_STEP_RETRY,
  blueprintCacheKey,
  withTuningDefaults,
  type BlueprintOutcome,
  type BlueprintResolverDeps,
  type BlueprintTuning,
  type DurableIo,
  type StepRetry,
} from './app/resolve-blueprint.js';
export type {
  ApplicationFacts,
  ApplicationStatus,
  ApplicationStatusOrMissing,
  ApplyOutcome,
  BlueprintHead,
  DurableNodeRef,
  BlueprintStorePort,
  BlueprintWikiPort,
  ConsolidatedCancel,
  OpsReviewMove,
  NoticePort,
  NoticeRequest,
  OrderSiblingState,
  ResolvedRefs,
} from './app/blueprint-ports.js';
export { parseApplicationStatus } from './app/blueprint-ports.js';
export { KyselyNoticeOutbox } from './infra/kysely-notice-outbox.js';
export { NoticeSender, type NoticeOutbox, type NoticeSource } from './app/notices.js';
export { applicationTimerHandlers, type PortalCheckPush } from './app/timer-handlers.js';
export { reasonLabel, isCopyBoundReason, UNBOUND_PENDING_COPY } from './app/reason-label.js';
export {
  BlueprintRestartSweep,
  BLUEPRINT_DEAD_GRACE_MS,
  isRunDead,
  BLUEPRINT_RESTART_AFTER_MS,
  type BlueprintSweepOutcome,
} from './app/blueprint-sweep.js';
export { KyselyBlueprintStore } from './infra/kysely-blueprint-store.js';
export { KyselyBlueprintWiki } from './infra/kysely-blueprint-wiki.js';
export { KyselyCuratorBacklog } from './infra/kysely-curator-backlog.js';
export { KyselyNoticeSource } from './infra/kysely-notice-source.js';
export {
  blueprintWorkflowId,
  registerBlueprintWorkflow,
  registerNoticeWorkflow,
  type BlueprintStarter,
} from './infra/dbos-blueprint.js';
export {
  BLUEPRINT_COMPILER_VERSION,
  MINOR_CONSENT_PHASE,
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
  /** Stage 6 guided self-submission (the HTTP routes and the vault's checklist notices use it). */
  readonly stage6: Stage6Service;
  /** FO-T6-2: the student's corrected-document requests (open / decline / list). */
  readonly corrections: CorrectionService;
  /** WF-07 sender (the vault's WF-04 notifies through the same port). */
  readonly notices: NoticePort;
  readonly timerHandlers: Partial<Record<TimerKind, TimerHandler>>;
  /** F-32: what the signed mute (e-mail token, Telegram button) calls: mutes at once, then applies an optional decision under its own CAS. */
  readonly reminderMute: {
    mute(applicationId: string, outcome: 'ACCEPTED' | 'REJECTED' | undefined): Promise<'MUTED' | 'NOT_FOUND'>;
  };
  /** WF-21 daily: OPEN correction requests past `expires_at` become EXPIRED. */
  readonly expireCorrections: () => Promise<{ readonly expired: number }>;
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

export {
  isSlotGroupFrozenIn,
  uploadTargetIn,
  countOpenMandatoryIn,
  linkDocumentIn,
  reopenItemsOfDocumentIn,
  type LinkOutcome,
  type LinkRequest,
} from './infra/checklist-store.js';
export { applyTranslationWaiverIn } from './infra/translation-waiver.js';
export { reevaluateWaiversAfterDocumentLossIn } from './infra/waiver-reevaluation.js';
export { PRE_SUBMISSION_STATUSES, translationWaiverApplies } from './domain/translation-waiver.js';
export { Stage6Service, DOWNLOAD_TTL_SECONDS, packFilename } from './app/stage6-service.js';
export type {
  ApplicationRecord,
  PackResult,
  PortalCheckPort,
  Stage6Store,
  SubmitResult,
} from './app/stage6-ports.js';
export { KyselyStage6Store } from './infra/kysely-stage6-store.js';
export { KyselyApplicationOps } from './infra/admin/application-ops.js';
export { KyselyMinorChecklist } from './infra/admin/minor-checklist.js';
export { RE_RESOLVE_STUCK_AFTER_MS, reResolveIn, type ReResolveOutcome } from './infra/admin/re-resolve.js';
export { applicationRoutes } from './http/routes.js';
export { CorrectionService } from './app/correction-service.js';
export { KyselyCorrectionStore, verifyCorrectionsIn } from './infra/kysely-correction-store.js';
export { uploadTarget, type UploadTarget } from './domain/corrections.js';
