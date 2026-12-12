/**
 * The counselor module (T6 M-B1, `RTE-counselor.answer`): a read-only, grounded, budgeted answer to a student's question, over the web and over the
 * linked Telegram chat. Public surface: the service, its ports, the adapters the composition root wires, and the two ingress adapters.
 */
export {
  CounselorService,
  INPUT_CEILING_TOKENS,
  type CounselorServiceDeps,
} from './app/counselor-service.js';
export type {
  AdmissionOutcome,
  AdmissionTicket,
  InboundClaim,
  AllowHostsSource,
  Channel,
  ClaimResult,
  CounselorFactsPort,
  CounselorEventsPort,
  CounselorFeedbackPort,
  CounselorGlobalGate,
  FeedbackPrompt,
  CounselorModelPort,
  CounselorStore,
  ModelOutcome,
  SliceCardPort,
  StoredReply,
  ThreadState,
  TurnRequest,
  TurnResult,
} from './app/ports.js';
export { KyselyCounselorStore } from './infra/kysely-counselor-store.js';
export { KyselyCounselorFacts } from './infra/kysely-counselor-facts.js';
export { KyselySliceCards } from './infra/kysely-slice-cards.js';
export { CounselorGate } from './infra/counselor-gate.js';
export {
  RouterCounselorModel,
  counselorCallFor,
  type CounselorPrices,
} from './infra/router-counselor-model.js';
export { counselorRoutes } from './http/routes.js';
export { COUNSELOR_TOOLS, type ToolDefinition } from './domain/tool-schemas.js';
export {
  COUNSELOR_LIMITS,
  COUNSELOR_DAILY_BREAKER,
  TURN_RESERVE_MICROS,
  admitTurn,
  microsOf,
} from './domain/quota.js';
export {
  selectCardRefs,
  questionKinds,
  MAX_CARDS_PER_TURN,
  type CardKind,
  type CardRef,
  type ProgramContext,
} from './domain/cards.js';
export {
  renderAccountFacts,
  waiverReasonView,
  type AccountFacts,
  type ApplicationFact,
  type ChecklistFact,
} from './domain/account-facts.js';
export {
  untrustedDocuments,
  fitToCeiling,
  MAX_QUESTION_CHARS,
  MAX_HISTORY_MESSAGES,
  type CardView,
  type HistoryMessage,
  type TurnInput,
} from './domain/turn-input.js';
export { asksForHuman, repeatsOf } from './domain/escalation.js';
