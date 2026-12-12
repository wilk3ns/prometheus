/**
 * Subpath export `@prometheus/infra-ports/telegram` (TC-19 F-26): the bot port is reachable only by the importers the depcruise rule
 * `telegram-port-importers` names, never through the barrel.
 *
 * TelegramPort is SEND-ONLY and its surface is closed: there is no method that downloads a user file (the file-download endpoint of the
 * Bot API is unrepresentable, so student documents can never enter the process through Telegram). Messages arrive fully rendered from
 * verbatim COPY-U1 strings; adapters never compose copy. One interface serves both bots: the student bot and the separate ops alert bot
 * (a second instance, send-only, never webhooked).
 */
export interface InlineButton {
  readonly text: string;
  /** Already signed (`callback-data.ts` of the msg module): at most 64 bytes. */
  readonly callbackData: string;
}

export interface SendOptions {
  readonly inlineKeyboard?: ReadonlyArray<ReadonlyArray<InlineButton>>;
}

export interface TelegramPort {
  sendMessage(chatId: bigint, text: string, options?: SendOptions): Promise<{ readonly messageId: number }>;
  /** Best-effort: a failure (message too old, already gone, outage) is swallowed and counted by the adapter, never thrown. */
  deleteMessage(chatId: bigint, messageId: number): Promise<void>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
}

/** The Bot API refused or could not be reached. `retryAfterSeconds` is set for a 429. */
export class TelegramApiError extends Error {
  override readonly name = 'TelegramApiError';
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    message: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number; readonly cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.status = options?.status;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

/**
 * A refusal that repeating the same call can never fix: the bot was blocked or the user deactivated (403), the chat or message does not
 * exist or the request is malformed (400, 404). 429, 5xx and a network failure carry no such status and stay transient.
 */
export function isPermanentTelegramFailure(error: unknown): boolean {
  return undeliverableClassOf(error) !== null;
}

/** Why a permanently refused update was undeliverable: the user blocked the bot (FORBIDDEN) or the request itself was refused (BAD_REQUEST). */
export type TelegramUndeliverableClass = 'FORBIDDEN' | 'BAD_REQUEST';

/** `null` for a transient failure (429, 5xx, network) and for anything that is not a Telegram API refusal. */
export function undeliverableClassOf(error: unknown): TelegramUndeliverableClass | null {
  if (!(error instanceof TelegramApiError)) return null;
  if (error.status === 403) return 'FORBIDDEN';
  return error.status === 400 || error.status === 404 ? 'BAD_REQUEST' : null;
}
