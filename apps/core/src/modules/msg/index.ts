/**
 * The msg module (T6 M-A1, TC-19 F-19): the durable e-mail outbox, its dispatcher and the Resend delivery webhooks. Other modules enqueue
 * through `OutboxEnqueuer.enqueueIn(tx, ...)` inside their own transaction; only this module (and the direct OTP / magic-link path of
 * identity) talks to the `MailTransportPort` (depcruise rule `mail-transport-importers`).
 */
export {
  OutboxEnqueuer,
  OutboxDispatcher,
  OutboxPurger,
  type DispatchOutcome,
  type DispatcherDeps,
} from './app/outbox-service.js';
export {
  ReceiptGroupWatch,
  RECEIPT_P0_AGE_S,
  RECEIPT_P1_AGE_S,
  type ReceiptAlarm,
  type ReceiptWatchDeps,
} from './app/receipt-watch.js';
export {
  EmailWebhooks,
  WebhookSignatureError,
  type ApplyOutcome,
  type DeliveryHooks,
  type DeliveryStore,
  type WebhookDeps,
} from './app/webhook-service.js';
export type {
  EnqueueRequest,
  GroupKind,
  MsgIncident,
  OutboxStore,
  PurgeCounts,
  StaleReceiptGroup,
  RecipientHasher,
  RenderInput,
  RenderResult,
  SealingPort,
  TemplateRenderer,
} from './app/ports.js';
export { TemplateRegistry } from './app/templates.js';
export { decideSend, type GateDecision, type GateFacts, type Purpose } from './domain/gate.js';
export { signSvix } from './domain/svix.js';
export { signUnsubscribeToken } from './domain/unsubscribe-token.js';
export { KyselyOutboxStore } from './infra/kysely-outbox-store.js';
export { AesGcmSealing } from './infra/aes-seal.js';
export { HmacRecipientHasher } from './infra/hmac-hasher.js';
export { msgRoutes } from './http/routes.js';
