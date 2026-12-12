import { TelegramApiError, type SendOptions, type TelegramPort } from '@prometheus/infra-ports/telegram';

/**
 * The Bot API methods this process may call. The union is CLOSED: the file-download method is not a member, so no call site can name
 * it (layer 1 of the three-layer ban of TC-19 F-26; layers 2 and 3 are the ESLint literal rule and the fitness script under `scripts/fitness/`).
 */
export type BotMethod = 'sendMessage' | 'deleteMessage' | 'answerCallbackQuery' | 'setWebhook' | 'getMe';

/** The ONLY place in the repository that holds the Bot API host (ESLint `no-restricted-syntax`, TC-19 F-26). */
const API_ORIGIN = 'https://api.telegram.org';

/** The updates the webhook is registered for: an allowlist, never a deny-list of media kinds. */
export const TELEGRAM_ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query'] as const;

export const MAX_MESSAGE_CHARS = 4096;
export const MAX_CALLBACK_DATA_BYTES = 64;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface TelegramBotApiOptions {
  readonly token: string;
  readonly timeoutMs?: number;
  /** Test seam; production uses the global `fetch`. */
  readonly fetch?: typeof fetch;
}

interface ApiEnvelope {
  readonly ok?: unknown;
  readonly result?: unknown;
  readonly error_code?: unknown;
  readonly parameters?: { readonly retry_after?: unknown };
}

/** Production Telegram adapter: plain `fetch` against the Bot API, no SDK. Never logs a token, a chat id or a message. */
export class TelegramBotApi implements TelegramPort {
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;
  private failedDeletes = 0;

  constructor(options: TelegramBotApiOptions) {
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.doFetch = options.fetch ?? fetch;
  }

  /** `deleteMessage` failures swallowed so far (the counter an operator reads; the failure is never thrown). */
  get deleteFailures(): number {
    return this.failedDeletes;
  }

  async sendMessage(
    chatId: bigint,
    text: string,
    options: SendOptions = {},
  ): Promise<{ readonly messageId: number }> {
    if (text.length === 0 || text.length > MAX_MESSAGE_CHARS)
      throw new RangeError(`a Telegram message is 1..${MAX_MESSAGE_CHARS} characters`);
    const keyboard = options.inlineKeyboard?.map((row) =>
      row.map((button) => {
        if (Buffer.byteLength(button.callbackData, 'utf8') > MAX_CALLBACK_DATA_BYTES)
          throw new RangeError(`callback_data is at most ${MAX_CALLBACK_DATA_BYTES} bytes`);
        return { text: button.text, callback_data: button.callbackData };
      }),
    );
    const result = await this.call('sendMessage', {
      chat_id: toChatNumber(chatId),
      text,
      link_preview_options: { is_disabled: true },
      ...(keyboard === undefined ? {} : { reply_markup: { inline_keyboard: keyboard } }),
    });
    const messageId = (result as { readonly message_id?: unknown } | null)?.message_id;
    if (typeof messageId !== 'number')
      throw new TelegramApiError('sendMessage answered without a message id');
    return { messageId };
  }

  async deleteMessage(chatId: bigint, messageId: number): Promise<void> {
    try {
      await this.call('deleteMessage', { chat_id: toChatNumber(chatId), message_id: messageId });
    } catch {
      this.failedDeletes += 1;
    }
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.call('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text === undefined ? {} : { text }),
    });
  }

  /** Registers the webhook (an ops step, never called by the request path): the allowlist and the secret token travel with it. */
  async setWebhook(url: string, secretToken: string): Promise<void> {
    await this.call('setWebhook', {
      url,
      secret_token: secretToken,
      allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
    });
  }

  /** Boot probe of the token: the bot's username. */
  async getMe(): Promise<string> {
    const result = await this.call('getMe', {});
    const username = (result as { readonly username?: unknown } | null)?.username;
    if (typeof username !== 'string') throw new TelegramApiError('getMe answered without a username');
    return username;
  }

  private async call(method: BotMethod, payload: Readonly<Record<string, unknown>>): Promise<unknown> {
    let res: Response;
    try {
      res = await this.doFetch(`${API_ORIGIN}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // the error text of a failed fetch can carry the URL, which holds the token: only its class leaves this function
      throw new TelegramApiError(`Telegram unreachable (${error instanceof Error ? error.name : 'unknown'})`);
    }
    const body = (await res.json().catch(() => ({}))) as ApiEnvelope;
    if (!res.ok || body.ok !== true) {
      const retryAfter = body.parameters?.retry_after;
      throw new TelegramApiError(`Telegram refused ${method} (HTTP ${res.status})`, {
        status: res.status,
        ...(typeof retryAfter === 'number' ? { retryAfterSeconds: retryAfter } : {}),
      });
    }
    return body.result;
  }
}

/** Telegram ids fit a double exactly (52 bits); the JSON body carries a number. */
function toChatNumber(chatId: bigint): number {
  const n = Number(chatId);
  if (!Number.isSafeInteger(n)) throw new RangeError('chat id is out of the safe integer range');
  return n;
}
