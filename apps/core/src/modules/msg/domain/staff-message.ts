/**
 * The outbox row of a staff message pushed to the student's Telegram chat (architect ruling P4a Q3; docs/08 Module 3 "delivered seamlessly"). The row carries NO text: the
 * payload names the stored, already scrubbed `msg.conversation_message`, which the dispatcher reads at send time. Pure.
 */
export const STAFF_MESSAGE_TEMPLATE = 'staff.message';
export const STAFF_MESSAGE_PAYLOAD_KEY = 'conversation_message_id';

/** One outbox row per staff message: a replay of the same message enqueues nothing. */
export const staffMessageIdempotencyKey = (conversationMessageId: string): string =>
  `staff-tg:${conversationMessageId}`;

/** The identifier the outbox keeps of a Telegram recipient (the keyed HMAC of the chat, never the chat id itself). */
export const telegramRecipientRef = (chatId: bigint | string): string => `telegram:${chatId}`;

/** The provider message id an outbox row records after a Telegram send: the row id and the Bot API's message id, never the chat. */
export const telegramProviderMessageId = (outboxId: string, messageId: number): string =>
  `tg:${outboxId}:${messageId}`;

export type StaffDelivery = 'TELEGRAM_QUEUED' | 'WEB_ONLY';
