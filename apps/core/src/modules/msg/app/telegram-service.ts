import { copyText, isLocale, renderCopy } from '@prometheus/copy';
import type { RateLimitPort } from '@prometheus/infra-ports';
import { sha256Hex } from '@prometheus/kernel';
import { TelegramApiError, undeliverableClassOf, type TelegramPort } from '@prometheus/infra-ports/telegram';
import { verifyCallbackData } from '../domain/callback-data.js';
import { scrubText } from '../domain/pii-scrubber.js';
import {
  MAX_TEXT_CHARS,
  classifyUpdate,
  inboundKeyOf,
  parseTextCommand,
  type ClassifiedUpdate,
} from '../domain/telegram-update.js';
import type { Locale } from './ports.js';
import type {
  AccountDirectory,
  CallbackAction,
  CounselorTurnPort,
  LinkedAccount,
  TelegramStore,
} from './telegram-ports.js';

/** `UNDELIVERABLE`: Telegram permanently refused the reply (bot blocked, chat gone); the claim is kept and Telegram must not retry. */
export type UpdateOutcome = 'PROCESSED' | 'DUPLICATE' | 'IGNORED' | 'UNDELIVERABLE' | 'RATE_LIMITED';

/**
 * Per-chat flood limits (architect MA2-C1): 20 updates a minute per chat (a STOP has its own bucket of the same size, so a flood of other
 * text never starves an opt-out), and one static "unlinked" reply per chat every 10 minutes. Over a limit the update is dropped and
 * answered 200, so Telegram does not retry it.
 */
export const CHAT_UPDATE_LIMIT = { limit: 20, windowSeconds: 60 } as const;
export const UNLINKED_REPLY_COOLDOWN_MS = 10 * 60 * 1000;

export interface TelegramBotDeps {
  readonly telegram: TelegramPort;
  readonly accounts: AccountDirectory;
  readonly store: TelegramStore;
  readonly counselor: CounselorTurnPort;
  readonly callbackKey: Buffer;
  /** Username of the bot without `@` (from config): the `/cmd@bot` suffix of a group-style command. */
  readonly botUsername: string;
  readonly rateLimit: RateLimitPort;
  /** The clock the callback replay bound is read against. */
  readonly now: () => Date;
  /** Actions a signed button may trigger, by action token. */
  readonly callbackActions: ReadonlyMap<string, CallbackAction>;
  /** `https://app.<domain>`: the portal and the vault upload page. */
  readonly appPublicOrigin: string;
  /** A fresh 256-bit token, base64url (43 characters). */
  readonly newToken: () => string;
  /** Allowlisted operational events only: the update id and its kind, never a body, a text or a chat id. */
  readonly log: (event: Record<string, unknown>) => void;
}

/** An unlinked chat has no stored preference: Telegram's UI language picks one of the three product locales; the platform default is Azerbaijani. */
const DEFAULT_LOCALE: Locale = 'az';

function localeOfTelegram(languageCode: string | undefined): Locale {
  const base = languageCode?.toLowerCase().split('-')[0] ?? '';
  return isLocale(base) ? base : DEFAULT_LOCALE;
}

/**
 * The Telegram bot's update handler (TC-19 F-26 / F-18). Every user-visible string is a verbatim COPY-U1 key; the media firewall runs
 * synchronously and reads nothing of a blocked message; text is scrubbed before it is stored or handed to the counselor; an unlinked chat
 * never reaches a model.
 */
export class TelegramBot {
  constructor(private readonly d: TelegramBotDeps) {}

  /** The webhook's body, already parsed. Throws only when processing failed, so the route answers 5xx and Telegram retries. */
  async handleUpdate(raw: unknown): Promise<UpdateOutcome> {
    const update = classifyUpdate(raw);
    if (update.kind === 'IGNORED') return 'IGNORED';
    if (!(await this.withinChatLimit(update))) return 'RATE_LIMITED';
    if (!(await this.d.store.claimUpdate(update.updateId))) return 'DUPLICATE';
    try {
      await this.dispatch(update);
    } catch (error) {
      const undeliverableClass = undeliverableClassOf(error);
      if (undeliverableClass !== null) {
        // a retry cannot succeed: the claim stays, the failure is logged by class only, and Telegram is answered 200
        this.d.log({
          event: 'TELEGRAM_UPDATE_UNDELIVERABLE',
          severity: 'P3',
          updateId: update.updateId,
          error: error instanceof Error ? error.name : 'unknown',
        });
        await this.d.store.completeUpdate(update.updateId, undeliverableClass);
        return 'UNDELIVERABLE';
      }
      await this.d.store.releaseUpdate(update.updateId);
      this.d.log({
        event: 'TELEGRAM_UPDATE_FAILED',
        severity: 'P2',
        updateId: update.updateId,
        error: error instanceof Error ? error.name : 'unknown',
      });
      throw error;
    }
    await this.d.store.completeUpdate(update.updateId);
    this.d.log({ event: 'TELEGRAM_UPDATE', updateId: update.updateId, kind: update.kind });
    return 'PROCESSED';
  }

  /** Counted before the claim, so a flood costs one Valkey hit per update and no database write. A limiter outage fails open: the counselor has its own durable quotas. */
  private async withinChatLimit(update: Exclude<ClassifiedUpdate, { kind: 'IGNORED' }>): Promise<boolean> {
    const stop = update.kind === 'TEXT' && parseTextCommand(update.text, this.d.botUsername).kind === 'STOP';
    const key = `tg:${stop ? 'stop' : 'upd'}:${update.chatId}`;
    try {
      const decision = await this.d.rateLimit.hit(
        key,
        CHAT_UPDATE_LIMIT.limit,
        CHAT_UPDATE_LIMIT.windowSeconds,
      );
      if (!decision.allowed) this.d.log({ event: 'TELEGRAM_CHAT_RATE_LIMITED', updateId: update.updateId });
      return decision.allowed;
    } catch {
      this.d.log({ event: 'TELEGRAM_RATE_LIMITER_DOWN', severity: 'P2', updateId: update.updateId });
      return true;
    }
  }

  private async dispatch(update: Exclude<ClassifiedUpdate, { kind: 'IGNORED' }>): Promise<void> {
    switch (update.kind) {
      case 'BLOCKED_MEDIA':
        return this.blockMedia(update);
      case 'CALLBACK':
        return this.callback(update);
      case 'TEXT':
        return this.text(update);
    }
  }

  /** Nothing of the message is read: it is deleted (best effort), and a linked student is pointed at the vault. */
  private async blockMedia(update: Extract<ClassifiedUpdate, { kind: 'BLOCKED_MEDIA' }>): Promise<void> {
    await this.d.telegram.deleteMessage(update.chatId, update.messageId);
    const account = await this.d.accounts.findByChat(update.chatId);
    if (account === null || !account.eligible || update.fromId !== update.chatId) {
      await this.sendUnlinked(update.chatId, localeOfTelegram(update.languageCode));
      return;
    }
    const token = this.d.newToken();
    const minted = await this.d.store.mintUploadLink(account.applicantId, sha256Hex(token));
    if (!minted) this.d.log({ event: 'TELEGRAM_UPLOAD_LINK_CAP', severity: 'P3', updateId: update.updateId });
    // the token travels in the URL FRAGMENT: it is never sent to a server, so a link scanner cannot redeem it (and it only routes, never
    // authenticates). Past the live-link cap the reply still goes out (the file was deleted), pointing at the upload page without a link.
    const uploadUrl = `${this.d.appPublicOrigin}/vault/upload${minted ? `#t=${token}` : ''}`;
    await this.send(
      update.chatId,
      renderCopy(account.locale, 'msg.telegram_media_blocked', { upload_url: uploadUrl }, { escape: 'none' }),
    );
  }

  private async text(update: Extract<ClassifiedUpdate, { kind: 'TEXT' }>): Promise<void> {
    const command = parseTextCommand(update.text, this.d.botUsername);
    // the link is only redeemable from the student's OWN private chat
    const ownChat = update.fromId === update.chatId;
    if (command.kind === 'START') {
      const account =
        command.token !== undefined && ownChat
          ? await this.d.accounts.redeemLinkToken(sha256Hex(command.token), update.chatId)
          : 'REFUSED';
      if (account === 'CHAT_TAKEN')
        return this.sendUnlinked(update.chatId, localeOfTelegram(update.languageCode));
      if (account === 'REFUSED') {
        // a retried or repeated /start (the token is spent) of a chat that is already linked is a greeting, not a refusal
        const linked = ownChat ? await this.d.accounts.findByChat(update.chatId) : null;
        if (linked === null || !linked.eligible)
          return this.sendUnlinked(update.chatId, localeOfTelegram(update.languageCode));
        return this.greet(update.chatId, linked);
      }
      return this.greet(update.chatId, account);
    }
    const account = await this.d.accounts.findByChat(update.chatId);
    if (account === null) return this.sendUnlinked(update.chatId, localeOfTelegram(update.languageCode));
    if (command.kind === 'STOP') {
      // honoured for any linked chat, eligible or not: an opt-out never waits on profile state
      await this.d.store.withdrawAllMarketing(account.applicantId);
      await this.send(update.chatId, copyText(account.locale, 'msg.marketing_unsubscribed'));
      return;
    }
    if (!account.eligible || !ownChat)
      return this.sendUnlinked(update.chatId, localeOfTelegram(update.languageCode));
    // the scrubber runs BEFORE the database and before anything that could call a model
    const scrubbedText = [...scrubText(update.text).text].slice(0, MAX_TEXT_CHARS).join('');
    await this.d.store.recordInboundTurn({
      applicantId: account.applicantId,
      chatId: update.chatId,
      updateId: update.updateId,
      messageId: update.messageId,
      scrubbedText,
    });
    await this.d.counselor.handleTurn({
      inboundKey: inboundKeyOf(update.updateId),
      applicantId: account.applicantId,
      chatId: update.chatId,
      locale: account.locale,
      scrubbedText,
    });
  }

  /** First turn of a freshly linked chat: the welcome, then the AI disclosure (EU AI Act Art. 50(1)). */
  private async greet(chatId: bigint, account: LinkedAccount): Promise<void> {
    await this.send(
      chatId,
      renderCopy(account.locale, 'msg.welcome', { first_name: account.firstName }, { escape: 'none' }),
    );
    await this.send(chatId, copyText(account.locale, 'msg.counselor_ai_disclosure'));
    await this.d.store.markDisclosureShown(account.applicantId);
  }

  private async callback(update: Extract<ClassifiedUpdate, { kind: 'CALLBACK' }>): Promise<void> {
    const account = update.fromId === update.chatId ? await this.d.accounts.findByChat(update.chatId) : null;
    const verified =
      account === null
        ? undefined
        : verifyCallbackData(this.d.callbackKey, account.applicantId, update.data, this.d.now());
    const action = verified === undefined ? undefined : this.d.callbackActions.get(verified.action);
    if (account !== null && verified !== undefined && action !== undefined)
      await action({ applicantId: account.applicantId, chatId: update.chatId, payload: verified.payload });
    else this.d.log({ event: 'TELEGRAM_CALLBACK_REFUSED', updateId: update.updateId });
    // a callback must always be answered or the client keeps its spinner; a refused one is answered silently
    await this.d.telegram.answerCallbackQuery(update.callbackQueryId);
  }

  /**
   * At most one static reply per chat per 10 minutes. The cooldown starts only AFTER the reply was accepted, so a failed send that Telegram
   * retries is still answered; a 429 on the reply is logged and swallowed (a retry would only feed the flood).
   */
  private async sendUnlinked(chatId: bigint, locale: Locale): Promise<void> {
    const key = `tg:unl:${chatId}`;
    try {
      if (await this.d.rateLimit.cooldownActive(key)) return;
    } catch {
      this.d.log({ event: 'TELEGRAM_RATE_LIMITER_DOWN', severity: 'P2' });
      return;
    }
    try {
      await this.send(
        chatId,
        renderCopy(
          locale,
          'msg.telegram_unlinked',
          { portal_url: this.d.appPublicOrigin },
          { escape: 'none' },
        ),
      );
    } catch (error) {
      if (!(error instanceof TelegramApiError) || error.status !== 429) throw error;
      this.d.log({ event: 'TELEGRAM_UNLINKED_REPLY_THROTTLED', severity: 'P3' });
      return;
    }
    await this.d.rateLimit.startCooldown(key, UNLINKED_REPLY_COOLDOWN_MS).catch(() => {
      this.d.log({ event: 'TELEGRAM_RATE_LIMITER_DOWN', severity: 'P2' });
    });
  }

  private async send(chatId: bigint, text: string): Promise<void> {
    await this.d.telegram.sendMessage(chatId, text);
  }
}
