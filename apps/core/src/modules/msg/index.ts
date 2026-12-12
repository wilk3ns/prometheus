/**
 * The msg module (T6 M-A1/M-A2, TC-19 F-19 / F-26): the durable e-mail outbox, its dispatcher, the Resend delivery webhooks and the Telegram bot channel. Other modules enqueue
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
  ConsentLedgerHook,
  MarketingKind,
  OutboxStore,
  PurgeCounts,
  StaleReceiptGroup,
  RecipientHasher,
  LinkedChatLookup,
  StudentTelegramSender,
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
export { enqueueStaffMessageIn } from './infra/staff-message-outbox.js';
export {
  STAFF_MESSAGE_PAYLOAD_KEY,
  STAFF_MESSAGE_TEMPLATE,
  telegramRecipientRef,
  type StaffDelivery,
} from './domain/staff-message.js';
export { emailRoutes } from './http/routes.js';
export { telegramRoutes } from './http/telegram-routes.js';
export { TelegramBot, type TelegramBotDeps, type UpdateOutcome } from './app/telegram-service.js';
export { UploadLinks } from './app/upload-links.js';
export type {
  AccountDirectory,
  CallbackAction,
  CounselorTurnPort,
  InboundTurn,
  LinkedAccount,
  TelegramStore,
  UploadLinkRedemption,
} from './app/telegram-ports.js';
export { classifyUpdate, parseTextCommand, type ClassifiedUpdate } from './domain/telegram-update.js';
export { signCallbackData, verifyCallbackData } from './domain/callback-data.js';
export { KyselyTelegramStore } from './infra/kysely-telegram-store.js';
export {
  TelegramSpikeWatch,
  TELEGRAM_SPIKE_THRESHOLD,
  type TelegramSpikeHook,
  type TelegramSpikeReport,
} from './app/telegram-spike.js';
export {
  ReminderMute,
  MUTE_ACTION,
  MuteOutcomeSchema,
  type MuteOutcome,
  type ReminderMutePort,
} from './app/reminder-mute.js';
export { muteRoutes } from './http/mute-routes.js';
export { signMuteToken, verifyMuteToken, MUTE_TOKEN_TTL_MS } from './domain/mute-token.js';
export { KyselyThreadTakeover } from './infra/kysely-thread-takeover.js';
export { OPS_KEY_PREFIX, staffMessageKey, isStaffMessageKey } from './domain/message-keys.js';
export { KyselyHumanMessages } from './infra/kysely-human-message.js';
