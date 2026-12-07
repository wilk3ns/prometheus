import type { TxScope } from '@prometheus/db';
import { MailDeliveryError, type MailTransportPort } from '@prometheus/infra-ports/mail';
import { MAX_ATTEMPTS, retryDelayMs } from '../domain/backoff.js';
import { decideSend } from '../domain/gate.js';
import { signUnsubscribeToken } from '../domain/unsubscribe-token.js';
import { reportDeadRow, type DeadRowReporter } from './dead-row.js';
import type {
  EnqueueRequest,
  MsgIncident,
  OutboxDeps,
  OutboxRow,
  OutboxStore,
  RenderedMail,
} from './ports.js';

/** The marketing row a gate refused, or any row whose message could not be built, is terminal; a transient provider failure re-queues. */
export type DispatchOutcome = 'SENT' | 'SUPPRESSED' | 'FAILED' | 'REQUEUED' | 'BOUNCED_HARD';

export interface DispatcherDeps extends OutboxDeps {
  readonly mail: MailTransportPort;
  readonly clock: { now(): Date };
  readonly appPublicOrigin: string;
  readonly unsubscribeKey: Buffer;
  readonly log: (event: Record<string, unknown>) => void;
  readonly onHardBounceFallback: (group: {
    readonly groupKey: string;
    readonly recipients: number;
  }) => Promise<void>;
  /** A fault only engineering can fix (a receipt whose source changed, a provider idempotency conflict): one P1 ticket. */
  readonly onIncident: (incident: MsgIncident) => Promise<void>;
}

type Rendered =
  { readonly kind: 'MAIL'; readonly mail: RenderedMail } | { readonly kind: 'FAIL'; readonly code: string };

const incidentOf = (code: MsgIncident['code'], row: OutboxRow): MsgIncident => ({
  code,
  outboxId: row.id,
  templateKey: row.templateKey,
  orderId: row.orderId,
});

const EMAIL_LIKE = /[^\s@/]+@[^\s@/]+\.[^\s@/]+/;
const LEASE_MS = 5 * 60_000;
const BATCH = 25;

/** Enqueue side: runs INSIDE the caller's transaction, so a message exists exactly when the state change that caused it committed. */
export class OutboxEnqueuer {
  constructor(private readonly d: OutboxDeps) {}

  enqueueIn(tx: TxScope, req: EnqueueRequest): Promise<'ENQUEUED' | 'DUPLICATE'> {
    if (!this.d.templates.isKnown(req.templateKey))
      throw new RangeError(`msg.outbox template ${req.templateKey} is not a known template`);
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
  ) {}

  purgeRecipientsIn(tx: TxScope, applicantId: string): Promise<void> {
    return this.store.purgeRecipientsIn(tx, applicantId, this.clock.now());
  }
}

/** Send side: claim -> gate (again) -> render -> provider -> record the provider message id. One row is one recipient is one provider call. */
export class OutboxDispatcher {
  constructor(private readonly d: DispatcherDeps) {}

  async runOnce(): Promise<readonly DispatchOutcome[]> {
    const now = this.d.clock.now();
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
    };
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
    if (row.channel !== 'EMAIL') return this.fail(row, 'CHANNEL_NOT_WIRED');
    const address = await this.addressOf(row);
    if (address.kind !== 'ADDRESS') return this.fail(row, address.kind);
    const to = address.to;
    const rendered = await this.render(row);
    if (rendered.kind !== 'MAIL') return this.fail(row, rendered.code);
    const mailText = rendered.mail;
    try {
      const result = await this.d.mail.send({
        to,
        subject: mailText.subject,
        html: mailText.html,
        language: row.locale,
        idempotencyKey: row.idempotencyKey,
        ...(row.listUnsubscribe && row.applicantId !== null
          ? {
              listUnsubscribeUrl: `${this.d.appPublicOrigin}/api/v1/public/unsubscribe/${signUnsubscribeToken(this.d.unsubscribeKey, { applicantId: row.applicantId, channel: 'EMAIL' })}`,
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
      const delay = row.attempts >= MAX_ATTEMPTS ? null : retryDelayMs(row.attempts);
      if (delay === null) return this.fail(row, 'SEND_RETRIES_EXHAUSTED');
      await store.requeue(row.id, 'SEND_TRANSIENT', new Date(this.d.clock.now().getTime() + delay));
      return 'REQUEUED';
    }
  }

  /** A built-in key renders from the row; a registered key goes to its module's renderer. Anything that does not render is TEMPLATE_INVALID. */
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
    } catch {
      return { kind: 'FAIL', code: 'TEMPLATE_INVALID' };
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
