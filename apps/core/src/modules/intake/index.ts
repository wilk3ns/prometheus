/**
 * Public API of the `intake` module (ENG-T3 §4): Gate 2 intent router, SERIALIZABLE voice slot / quota,
 * ElevenLabs token mint + webhooks + durable WF-11, chat intake, slot reconciliation (USER_EDITED precedence) and
 * intake completion into persisted matches. Infra adapters are exported for the composition root only.
 */
export {
  IntakeService,
  acquireVoiceSlot,
  slotMap,
  COMPLETION_THRESHOLD_PCT,
  CHAT_LIMITS,
  chatBudgetKey,
  type IntakeServiceDeps,
  type IntakeConfig,
  type Matcher,
} from './app/intake-service.js';
export { VoiceWebhooks, type VoiceWebhookDeps } from './app/voice-webhooks.js';
export { PostCallSteps } from './app/post-call.js';
export { VoiceMeter, type MeterOutcome, type StructuredLog } from './app/voice-meter.js';
export { VoicePolicyGate } from './app/voice-policy.js';
export {
  ConversationAttribution,
  type Attribution,
  type UnattributedReason,
} from './app/voice-attribution.js';
export { UnattributedCalls, type UnattributedSettlement } from './app/unattributed-call.js';
export {
  VoiceReconciler,
  type ReconcilerConfig,
  type ReconcilerDeps,
  type SweepReport,
} from './app/voice-reconciler.js';
export { ClaimReplyGuard, type AllowHostsSource } from './infra/claim-reply-guard.js';
export type {
  ReplyGuardPort,
  ReplyScreening,
  ReplyWithheldReason,
  ChatBudgetPort,
  ChatInheritance,
  IntakeStore,
  NewSessionRecord,
  PostCallSummary,
  PostCallWorkflowPort,
} from './app/ports.js';
export {
  completeness,
  validatePatches,
  toAcademicProfile,
  toMatchInput,
  SLOT_CATALOG_PROMPT,
  type SlotMap,
} from './domain/slots.js';
export {
  decideVoiceCall,
  decideDisclosure,
  decideIntentRoute,
  reserveCall,
  refundCall,
  reconcileCall,
  chargeExtraCall,
  unpaidWorstCaseSeconds,
  AGENT_VARIANT_SECONDS,
  secondsCap,
  isUzbekistan,
  SLOT_TTL_SECONDS,
  VOICE_CALL_CAP_USD,
  VOICE_LLM_ALLOWLIST,
  VOICE_LLM_CEILING_USD,
  VOICE_LLM_MAX_TOKENS,
  voicePlatformUsd,
  voiceCallKey,
  unattributedCallKey,
  coldTrafficBlocksVoice,
  type QuotaState,
  type CallKind,
} from './domain/voice-rules.js';
export { KyselyIntakeStore } from './infra/kysely-intake-store.js';
export { RouterIntakeChat, RouterSlotExtractor, intakeChatVars } from './infra/router-intake.js';
export {
  registerPostCallWorkflow,
  postCallWorkflowId,
  retryDelays,
  DEFAULT_VENDOR_RETRY,
  type VendorRetryPolicy,
} from './infra/post-call-workflow.js';
export { intakeRoutes, TOOL_SECRET_HEADER, POST_CALL_SIGNATURE_HEADER } from './http/routes.js';
export { voiceCleanupHook, chatTombstoneHook } from './app/cleanup-hook.js';
export { annualBudgetOfIn } from './infra/academic-budget.js';
export { grantPaidVoiceBonusIn } from './infra/paid-bonus.js';
export { intakeTimerHandlers } from './app/timer-handlers.js';
export { voiceTimeoutKey } from './domain/voice-timeout.js';
