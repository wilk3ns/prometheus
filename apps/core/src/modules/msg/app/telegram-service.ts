import { copyText, renderCopy } from '@prometheus/copy';
import { sha256Hex } from '@prometheus/kernel';
import { undeliverableClassOf, type TelegramPort } from '@prometheus/infra-ports/telegram';
import { verifyCallbackData } from '../domain/callback-data.js';
import { scrubText } from '../domain/pii-scrubber.js';
import {
  MAX_TEXT_CHARS,
  classifyUpdate,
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
export type UpdateOutcome = 'PROCESSED' | 'DUPLICATE' | 'IGNORED' | 'UNDELIVERABLE';

export interface TelegramBotDeps {
  readonly telegram: TelegramPort;
  readonly accounts: AccountDirectory;
  readonly store: TelegramStore;
  readonly counselor: CounselorTurnPort;
  readonly callbackKey: Buffer;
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

const LOCALE_OF_LANGUAGE: Readonly<Record<string, Locale>> = { az: 'az', ru: 'ru', en: 'en' };
/** An unlinked chat has no stored preference: Telegram's UI language picks one of the three product locales; the platform default is Azerbaijani. */
const DEFAULT_LOCALE: Locale = 'az';

function localeOfTelegram(languageCode: string | undefined): Locale {
  const base = languageCode?.toLowerCase().split('-')[0] ?? '';
  return LOCALE_OF_LANGUAGE[base] ?? DEFAULT_LOCALE;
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
    const command = parseTextCommand(update.text);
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
      inboundKey: `tg:in:${update.updateId}`,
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

  private sendUnlinked(chatId: bigint, locale: Locale): Promise<void> {
    return this.send(
      chatId,
      renderCopy(locale, 'msg.telegram_unlinked', { portal_url: this.d.appPublicOrigin }, { escape: 'none' }),
    );
  }

  private async send(chatId: bigint, text: string): Promise<void> {
    await this.d.telegram.sendMessage(chatId, text);
  }
}
