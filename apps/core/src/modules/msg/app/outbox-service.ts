import type { TxScope } from '@prometheus/db';
import { renderCopy } from '@prometheus/copy';
import { MailDeliveryError, type MailTransportPort } from '@prometheus/infra-ports/mail';
import { isPermanentTelegramFailure } from '@prometheus/infra-ports/telegram';
import { retryDelayMs } from '../domain/backoff.js';
import { decideSend } from '../domain/gate.js';
import {
  mutePageUrl,
  unsubscribeApiUrl,
  unsubscribePageUrl,
  urlLabel,
  withMailLinks,
  type MailLink,
} from '../domain/mail-links.js';
import {
  STAFF_MESSAGE_PAYLOAD_KEY,
  STAFF_MESSAGE_TEMPLATE,
  telegramProviderMessageId,
} from '../domain/staff-message.js';
import { signUnsubscribeToken } from '../domain/unsubscribe-token.js';
import { reportDeadRow, type DeadRowReporter } from './dead-row.js';
import type {
  EnqueueRequest,
  LinkedChatLookup,
  MsgIncident,
  MsgRowIncident,
  OutboxDeps,
  OutboxRow,
  OutboxStore,
  RenderedMail,
  StudentTelegramSender,
} from './ports.js';

/** The marketing row a gate refused, or any row whose message could not be built, is terminal; a transient provider failure re-queues. */
export type DispatchOutcome = 'SENT' | 'SUPPRESSED' | 'FAILED' | 'REQUEUED' | 'BOUNCED_HARD';

export interface DispatcherDeps extends OutboxDeps {
  readonly mail: MailTransportPort;
  readonly clock: { now(): Date };
  /** The student bot (a staff message pushed to a linked chat) and the chat lookup it reads at send time. */
  readonly telegram: StudentTelegramSender;
  readonly chats: LinkedChatLookup;
  /** The apex (`https://prometheusedu.eu`): where the mailbox pages and the one-click unsubscribe endpoint live. NOT the student app's origin. */
  readonly publicSiteOrigin: string;
  readonly unsubscribeKey: Buffer;
  /** The signed mute token of an application's reminder (the e-mail mute link). */
  readonly muteToken: (applicationId: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
  readonly onHardBounceFallback: (group: {
    readonly groupKey: string;
    readonly recipients: number;
  }) => Promise<void>;
  /** A fault only engineering can fix (a receipt whose source changed, a provider idempotency conflict): one P1 ticket. */
  readonly onIncident: (incident: MsgIncident) => Promise<void>;
}

type Rendered =
  | { readonly kind: 'MAIL'; readonly mail: RenderedMail }
  | { readonly kind: 'FAIL'; readonly code: string }
  /** The renderer threw (a database blip while it read its source): the row is not at fault, the attempt is retried. */
  | { readonly kind: 'TRANSIENT' };

const incidentOf = (code: MsgRowIncident['code'], row: OutboxRow): MsgIncident => ({
  code,
  outboxId: row.id,
  templateKey: row.templateKey,
  orderId: row.orderId,
});

/** The one e-mail that carries a mute link (the 7-day portal-check reminder, TC-19 F-32). */
const PORTAL_CHECK_TEMPLATE = 'msg.portal_check_reminder';
const EMAIL_LIKE = /[^\s@/]+@[^\s@/]+\.[^\s@/]+/;
const LEASE_MS = 5 * 60_000;
const BATCH = 25;

/** Enqueue side: runs INSIDE the caller's transaction, so a message exists exactly when the state change that caused it committed. */
export class OutboxEnqueuer {
  constructor(private readonly d: OutboxDeps) {}

  enqueueIn(tx: TxScope, req: EnqueueRequest): Promise<'ENQUEUED' | 'DUPLICATE'> {
    if (!this.d.templates.isKnown(req.templateKey))
      throw new RangeError(`msg.outbox template ${req.templateKey} is not a known template`);
    // the payload is public facts only: exactly the variables the template reads (a name, a phone number, a free-text field has no key to hide behind)
    const allowed = this.d.templates.allowedPayloadKeys(req.templateKey);
    for (const key of Object.keys(req.payload))
      if (!allowed.has(key))
        throw new RangeError(`msg.outbox template ${req.templateKey} does not take a payload key ${key}`);
    for (const value of Object.values(req.payload))
      if (EMAIL_LIKE.test(value)) throw new RangeError('outbox payload carries no e-mail address');
    const hmac = this.d.hasher.hash(req.recipient.email);
    const sealed =
      req.recipient.role === 'APPLICANT'
        ? null
        : (id: string) => this.d.sealing.seal((req.recipient as { email: string }).email, id);
    return this.d.store.enqueueIn(tx, req, hmac, sealed);
  }
}

/** U-2 side: the erasure transaction calls this before the account (and its rows) is deleted. */
export class OutboxPurger {
  constructor(
    private readonly store: OutboxStore,
    private readonly clock: { now(): Date },
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  /** No P1 for a purged receipt (the order and its receipt record are retained; D3a blocks erasure while money moves): a P3 line with counts only. */
  async purgeRecipientsIn(tx: TxScope, applicantId: string): Promise<void> {
    const counts = await this.store.purgeRecipientsIn(tx, applicantId, this.clock.now());
    if (counts.rows > 0)
      this.log({
        event: 'OUTBOX_PURGED_BY_ERASURE',
        severity: 'P3',
        rows: counts.rows,
        receiptGroups: counts.receiptGroups,
      });
  }
}

/** Send side: claim -> gate (again) -> render -> provider -> record the provider message id. One row is one recipient is one provider call. */
export class OutboxDispatcher {
  constructor(private readonly d: DispatcherDeps) {}

  async runOnce(): Promise<readonly DispatchOutcome[]> {
    const now = this.d.clock.now();
    // a row whose attempt budget is spent dies BEFORE the claim: claiming it would break the attempts CHECK and abort the whole batch
    for (const dead of await this.d.store.failExhausted(now)) await reportDeadRow(this.reporter, dead);
    const rows = await this.d.store.claimDue(now, BATCH, LEASE_MS);
    const out: DispatchOutcome[] = [];
    for (const row of rows) out.push(await this.dispatch(row));
    return out;
  }

  private get reporter(): DeadRowReporter {
    return {
      templates: this.d.templates,
      log: this.d.log,
      onFallback: this.d.onHardBounceFallback,
      onIncident: this.d.onIncident,
    };
  }

  private unsubscribeToken(applicantId: string): string {
    return signUnsubscribeToken(this.d.unsubscribeKey, { applicantId, channel: 'EMAIL' });
  }

  /**
   * The visible links of a mail (the header alone is invisible to a person): marketing rows carry the unsubscribe page (COPY-U1 has no label for it, so the link shows itself; flagged
   * upstream), the portal-check reminder carries the mute page labelled with the mute button's own COPY-U1 string.
   */
  private withLinks(row: OutboxRow, html: string): string {
    const links: MailLink[] = [];
    if (row.listUnsubscribe && row.applicantId !== null) {
      const href = unsubscribePageUrl(
        this.d.publicSiteOrigin,
        row.locale,
        this.unsubscribeToken(row.applicantId),
      );
      links.push({ href, labelHtml: urlLabel(href) });
    }
    if (row.templateKey === PORTAL_CHECK_TEMPLATE && row.applicationId !== null) {
      links.push({
        href: mutePageUrl(this.d.publicSiteOrigin, row.locale, this.d.muteToken(row.applicationId)),
        labelHtml: renderCopy(row.locale, 'msg.portal_check_mute_btn', {}, { escape: 'html' }),
      });
    }
    return withMailLinks(html, links);
  }

  /** FAILED is terminal and, like a suppression, can be the last live row of a critical group. */
  private async fail(row: OutboxRow, code: string): Promise<DispatchOutcome> {
    await reportDeadRow(this.reporter, await this.d.store.markFailed(row.id, code, this.d.clock.now()));
    return 'FAILED';
  }

  private async dispatch(row: OutboxRow): Promise<DispatchOutcome> {
    const { store } = this.d;
    const facts = await store.gateFacts(row);
    const gate = decideSend({
      purpose: row.purpose,
      channel: row.channel,
      latestMarketingConsent: facts.latestMarketingConsent,
      emailSuppressed: facts.emailSuppressed,
      listUnsubscribe: row.listUnsubscribe,
    });
    if (!gate.send) {
      await reportDeadRow(this.reporter, await store.markSuppressed(row.id, gate.reason, this.d.clock.now()));
      this.d.log({ event: 'OUTBOX_SUPPRESSED', outboxId: row.id, reason: gate.reason });
      return 'SUPPRESSED';
    }
    if (row.channel === 'TELEGRAM') return this.sendTelegram(row);
    if (row.channel !== 'EMAIL') return this.fail(row, 'CHANNEL_NOT_WIRED');
    const address = await this.addressOf(row);
    if (address.kind !== 'ADDRESS') return this.fail(row, address.kind);
    const to = address.to;
    const rendered = await this.render(row);
    if (rendered.kind === 'TRANSIENT') return this.retryOrExhaust(row, 'RENDER_TRANSIENT');
    if (rendered.kind !== 'MAIL') return this.fail(row, rendered.code);
    const mailText = rendered.mail;
    try {
      const result = await this.d.mail.send({
        to,
        subject: mailText.subject,
        html: this.withLinks(row, mailText.html),
        language: row.locale,
        idempotencyKey: row.idempotencyKey,
        ...(row.listUnsubscribe && row.applicantId !== null
          ? {
              listUnsubscribeUrl: unsubscribeApiUrl(
                this.d.publicSiteOrigin,
                this.unsubscribeToken(row.applicantId),
              ),
            }
          : {}),
      });
      await store.markSent(row.id, result.providerMessageId, this.d.clock.now());
      return 'SENT';
    } catch (error) {
      if (error instanceof MailDeliveryError && error.code === 'IDEMPOTENCY_CONFLICT') {
        // the provider holds other bytes under this key: a retry can never succeed and a silent drop would hide it
        const failed = await this.fail(row, 'IDEMPOTENCY_CONFLICT');
        await this.d.onIncident(incidentOf('IDEMPOTENCY_CONFLICT', row));
        return failed;
      }
      if (error instanceof MailDeliveryError && error.permanent) {
        await reportDeadRow(this.reporter, await store.hardBounce(row.id, this.d.clock.now()));
        return 'BOUNCED_HARD';
      }
      return this.retryOrExhaust(row, 'SEND_TRANSIENT');
    }
  }

  /**
   * A staff message on the student's Telegram chat: the row names the stored message, the text is read (already scrubbed) and the chat is looked up NOW, so an unlinked student
   * or an erased message dies as a dead row instead of reaching a stale chat. The text is sent verbatim. Telegram has no idempotency key: a crash between the send and `markSent`
   * can deliver twice, which the lease bounds (accepted). The provider id keeps the row and Telegram's message id, never the chat.
   */
  private async sendTelegram(row: OutboxRow): Promise<DispatchOutcome> {
    if (row.templateKey !== STAFF_MESSAGE_TEMPLATE) return this.fail(row, 'CHANNEL_NOT_WIRED');
    const messageId = row.payload[STAFF_MESSAGE_PAYLOAD_KEY];
    if (row.applicantId === null || messageId === undefined) return this.fail(row, 'RECIPIENT_GONE');
    const chat = await this.d.chats.findChatByApplicant(row.applicantId);
    if (chat === null) return this.fail(row, 'TELEGRAM_UNLINKED');
    const text = await this.d.store.staffMessageText(row.applicantId, messageId);
    if (text === null) return this.fail(row, 'SOURCE_ERASED');
    try {
      const sent = await this.d.telegram.send(chat.chatId, text);
      await this.d.store.markSent(
        row.id,
        telegramProviderMessageId(row.id, sent.messageId),
        this.d.clock.now(),
      );
      return 'SENT';
    } catch (error) {
      // a 403 (blocked) or a 400/404 can never succeed; 429, 5xx and a network failure back off like any transient failure
      if (isPermanentTelegramFailure(error)) return this.fail(row, 'TELEGRAM_REFUSED');
      return this.retryOrExhaust(row, 'SEND_TRANSIENT');
    }
  }

  /** A transient failure (the provider, or a renderer's source): back off, and at the end of the budget the row is a dead row. */
  private async retryOrExhaust(
    row: OutboxRow,
    code: 'SEND_TRANSIENT' | 'RENDER_TRANSIENT',
  ): Promise<DispatchOutcome> {
    const delay = retryDelayMs(row.attempts);
    if (delay === null) return this.fail(row, 'SEND_RETRIES_EXHAUSTED');
    await this.d.store.requeue(row.id, code, new Date(this.d.clock.now().getTime() + delay));
    return 'REQUEUED';
  }

  /**
   * A built-in key renders from the row; a registered key goes to its module's renderer. TEMPLATE_INVALID is only an unknown key or a
   * built-in key that does not render (null): both are deterministic. A throw is never the row's fault (the renderer reads live sources,
   * so a database blip throws) and is retried (M-A1 F-2).
   */
  private async render(row: OutboxRow): Promise<Rendered> {
    const { templates } = this.d;
    if (!templates.isKnown(row.templateKey)) return { kind: 'FAIL', code: 'TEMPLATE_INVALID' };
    const renderer = templates.rendererFor(row.templateKey);
    try {
      if (renderer === undefined) {
        const mail = templates.renderBuiltIn(row.templateKey, row.locale, row.payload);
        return mail === null ? { kind: 'FAIL', code: 'TEMPLATE_INVALID' } : { kind: 'MAIL', mail };
      }
      const result = await renderer.render({
        templateKey: row.templateKey,
        locale: row.locale,
        payload: row.payload,
        recipientRole: row.recipientRole,
        orderId: row.orderId,
        applicationId: row.applicationId,
        applicantId: row.applicantId,
      });
      if (!('kind' in result)) return { kind: 'MAIL', mail: result };
      if (result.kind === 'GONE') return { kind: 'FAIL', code: result.code };
      await this.d.onIncident(incidentOf('RENDER_SOURCE_CHANGED', row));
      return { kind: 'FAIL', code: 'RENDER_SOURCE_CHANGED' };
    } catch (e) {
      // the error NAME only: a message can carry a SQL fragment or a recipient value
      this.d.log({
        event: 'OUTBOX_RENDER_THROWN',
        outboxId: row.id,
        templateKey: row.templateKey,
        attempts: row.attempts,
        error: e instanceof Error ? e.name : 'unknown',
      });
      return { kind: 'TRANSIENT' };
    }
  }

  /**
   * A sealed address that cannot be opened (a retired key, a corrupted envelope, a row copied between rows) can NEVER be sent: it is a dead
   * row (FAILED / SEALED_ADDRESS_UNREADABLE), not an exception that aborts the batch and poisons every later claim of the queue.
   */
  private async addressOf(
    row: OutboxRow,
  ): Promise<
    | { readonly kind: 'ADDRESS'; readonly to: string }
    | { readonly kind: 'RECIPIENT_GONE' | 'SEALED_ADDRESS_UNREADABLE' }
  > {
    if (row.recipientRole === 'APPLICANT') {
      const email = row.applicantId === null ? null : await this.d.store.applicantEmail(row.applicantId);
      return email === null ? { kind: 'RECIPIENT_GONE' } : { kind: 'ADDRESS', to: email };
    }
    if (row.ciphertext === null) return { kind: 'RECIPIENT_GONE' };
    try {
      return { kind: 'ADDRESS', to: this.d.sealing.open(row.ciphertext, row.id) };
    } catch {
      return { kind: 'SEALED_ADDRESS_UNREADABLE' };
    }
  }
}
