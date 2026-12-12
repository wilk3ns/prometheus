import {
  TelegramApiError,
  type InlineButton,
  type SendOptions,
  type TelegramPort,
} from '@prometheus/infra-ports/telegram';

export interface FakeSentMessage {
  readonly messageId: number;
  /** Decimal string: a Telegram id is a bigint and JSON has none. */
  readonly chatId: string;
  readonly text: string;
  readonly inlineKeyboard: ReadonlyArray<ReadonlyArray<InlineButton>>;
}

export interface FakeTelegramLog {
  readonly messages: readonly FakeSentMessage[];
  readonly deleted: ReadonlyArray<{ readonly chatId: string; readonly messageId: number }>;
  readonly answers: ReadonlyArray<{ readonly callbackQueryId: string; readonly text: string | null }>;
}

/**
 * LOCAL ONLY (never reachable from `prod.ts`, depcruise `prod-composition-never-local`): an in-memory Telegram that records every call,
 * so the integration tests and `smoke:t6` assert what the bot said without a network. Two instances exist in the local composition: the
 * student bot and the separate, send-only ops alert bot.
 */
export class TelegramFake implements TelegramPort {
  private messages: FakeSentMessage[] = [];
  private deletions: Array<{ chatId: string; messageId: number }> = [];
  private callbackAnswers: Array<{ callbackQueryId: string; text: string | null }> = [];
  private nextMessageId = 1000;
  private failures = 0;
  private failureStatus: number | undefined;
  private deleteShouldFail = false;

  async sendMessage(
    chatId: bigint,
    text: string,
    options: SendOptions = {},
  ): Promise<{ readonly messageId: number }> {
    await Promise.resolve();
    if (this.failures > 0) {
      this.failures -= 1;
      throw new TelegramApiError(
        'fake: Telegram unreachable',
        this.failureStatus === undefined ? {} : { status: this.failureStatus },
      );
    }
    if (text.length === 0 || text.length > 4096)
      throw new RangeError('a Telegram message is 1..4096 characters');
    for (const row of options.inlineKeyboard ?? [])
      for (const button of row)
        if (Buffer.byteLength(button.callbackData, 'utf8') > 64)
          throw new RangeError('callback_data is at most 64 bytes');
    const messageId = this.nextMessageId++;
    this.messages.push({
      messageId,
      chatId: chatId.toString(),
      text,
      inlineKeyboard: options.inlineKeyboard ?? [],
    });
    return { messageId };
  }

  async deleteMessage(chatId: bigint, messageId: number): Promise<void> {
    await Promise.resolve();
    // best-effort like the real adapter: a failure is swallowed, so the call is recorded only when it would have succeeded
    if (this.deleteShouldFail) return;
    this.deletions.push({ chatId: chatId.toString(), messageId });
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await Promise.resolve();
    this.callbackAnswers.push({ callbackQueryId, text: text ?? null });
  }

  /** Failure injection: the next `count` sends throw (a network-style failure, or an HTTP `status` such as 403 or 429). */
  failNextSends(count: number, status?: number): void {
    this.failures = count;
    this.failureStatus = status;
  }

  failDeletes(on: boolean): void {
    this.deleteShouldFail = on;
  }

  log(): FakeTelegramLog {
    return {
      messages: [...this.messages],
      deleted: [...this.deletions],
      answers: [...this.callbackAnswers],
    };
  }

  reset(): void {
    this.messages = [];
    this.deletions = [];
    this.callbackAnswers = [];
    this.failures = 0;
    this.deleteShouldFail = false;
  }
}
