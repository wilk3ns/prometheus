/**
 * Public API of the `vault` module (ENG-T5): the zero-biometric document vault. WF-04 `DocumentValidate` (sandbox job, CDR hash
 * check, `$0` dedupe, blind vision read, deterministic judge, checklist link, passport fraud check), the upload / confirm /
 * status routes, the essay review (`RTE-essay.review`), the retention purge and the transactional blob-erasure outbox drainer.
 * Infra adapters are exported for the composition root only.
 */
export {
  BlobErasureDrainer,
  DRAIN_BATCH,
  STUCK_AFTER_ATTEMPTS,
  type DrainReport,
} from './infra/blob-erasure-drainer.js';
export {
  DocumentService,
  LINK_TTL_SECONDS,
  MAX_OPEN_UPLOADS,
  SANDBOX_JOBS_PER_HOUR,
  UNCONFIRMED_UPLOAD_TTL_MS,
  UPLOAD_SLOTS_PER_HOUR,
  type DocumentStore,
  type DocumentValidationPort,
} from './app/document-service.js';
export { EssayService, ESSAY_PROMPT_VERSION, type EssayStore } from './app/essay-service.js';
export { validateEssayReview, type DropReason } from './domain/essay-validators.js';
export { sandboxDeclaredType } from './domain/requirement-handling.js';
export { MAX_REDRIVES, planRedrive, type RedrivePlan } from './app/redrive-plan.js';
export { DocumentValidator, type ValidateDeps, type ValidateOutcome } from './app/validate-document.js';
export type { DocVlmPort, EssayModelPort, MrzReferralPort, ValidationStore } from './app/ports.js';
export { KyselyDocumentStore } from './infra/kysely-document-store.js';
export { KyselyValidationStore } from './infra/kysely-validation-store.js';
export { KyselyEssayStore } from './infra/kysely-essay-store.js';
export { RouterDocVlm, RouterEssayModel } from './infra/router-models.js';
export {
  registerDocumentWorkflow,
  documentWorkflowId,
  retryBudgetSeconds,
  type DocumentWorkflowOptions,
  sandboxWorkflowId,
  SANDBOX_QUEUE,
  SANDBOX_STEP_RETRY,
  type DocumentWorkflowPort,
  type WorkflowState,
} from './infra/dbos-validate.js';
export { vaultRoutes, art9WithdrawalRoutes } from './http/routes.js';
export {
  Art9WithdrawalService,
  type Art9WithdrawalDeps,
  type Art9WithdrawalOutcome,
  type Art9WithdrawalStore,
} from './app/art9-withdrawal-service.js';
export { KyselyArt9WithdrawalStore } from './infra/kysely-art9-withdrawal-store.js';
export {
  applicantOfDocument,
  documentIdsOfApplicantIn,
  makeErasureDueIn,
  nameEveryObjectOfApplicantIn,
} from './infra/erasure-replay-queue.js';
export {
  vaultPurgeHandlers,
  handoverExpiryHandlers,
  type PurgeTimerStore,
  type ExportTimerStore,
} from './app/purge-timers.js';
export { HandoverService, type HandoverStore, type HandoverDeps } from './app/handover-service.js';
export { KyselyHandoverStore } from './infra/kysely-handover-store.js';
export { KyselyDocumentAdmin } from './infra/admin/document-admin.js';
export { guardBlobReaderAgainstL0 } from './infra/blob-reader-l0-guard.js';
