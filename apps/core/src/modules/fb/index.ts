/**
 * The feedback engine (T6 M-B2, ENG-T6 5.2 `fb`, "Looking Glass" intake): signed prompts, anti-fatigue, sacred-path suppression, a synchronous
 * pre-database comment scrubber, the single-use parent cookie. It spends nothing (FIN-FB-01: no model call exists in this module).
 */
export {
  FeedbackService,
  COUNSELOR_REPLY_SURFACE,
  PARENT_TOKENS_PER_ORDER,
  type FeedbackServiceDeps,
} from './app/feedback-service.js';
export type {
  CommentModerationPort,
  EnrichOutcome,
  FatigueDecision,
  FeedbackStore,
  NewFeedbackEvent,
  ParentOrderPort,
  SacredFactsPort,
  SessionPromptGate,
  StoredFeedback,
  SubjectOwnershipPort,
} from './app/ports.js';
export { KyselyFeedbackLoop } from './infra/kysely-feedback-loop.js';
export { KyselyCommentModeration } from './infra/kysely-comment-moderation.js';
export { KyselyFeedbackStore } from './infra/kysely-feedback-store.js';
export { KyselySacredFacts, KyselySubjectOwnership } from './infra/kysely-sacred-facts.js';
export { feedbackRoutes } from './http/routes.js';
export { scrubFeedbackComment, scrubFeedbackRoute, MAX_COMMENT_CHARS } from './domain/comment.js';
export { FeedbackUpkeep, type FeedbackUpkeepDeps } from './app/feedback-upkeep.js';
export { signPrompt, verifyPrompt, PROMPT_TTL_SECONDS, type PromptClaims } from './domain/prompt-token.js';
export {
  FATIGUE,
  FRESH_FATIGUE,
  decideFatigue,
  recordPrompt,
  recordDismiss,
  type FatigueState,
  type FatigueSuppression,
} from './domain/fatigue.js';
export { sacredSuppression, counselorReplyRatable, type SacredFacts } from './domain/sacred-path.js';
export { PARENT_COOKIE, PARENT_TOKEN_TTL_SECONDS } from './domain/parent-token.js';
