import type { TxScope } from '@prometheus/db';
import { isKnownTemplate, renderTemplate } from './templates.js';
import { MailDeliveryError, type MailTransportPort } from '@prometheus/infra-ports';
import { MAX_ATTEMPTS, retryDelayMs } from '../domain/backoff.js';
import { decideSend } from '../domain/gate.js';
import { signUnsubscribeToken } from '../domain/unsubscribe-token.js';
import type { EnqueueRequest, OutboxDeps, OutboxRow } from './ports.js';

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
}

const EMAIL_LIKE = /[^\s@/]+@[^\s@/]+\.[^\s@/]+/;
const LEASE_MS = 5 * 60_000;
const BATCH = 25;

/** Enqueue side: runs INSIDE the caller's transaction, so a message exists exactly when the state change that caused it committed. */
export class OutboxEnqueuer {
  constructor(private readonly d: OutboxDeps) {}

  enqueueIn(tx: TxScope, req: EnqueueRequest): Promise<'ENQUEUED' | 'DUPLICATE'> {
    if (!isKnownTemplate(req.templateKey))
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
      const closed = await store.markSuppressed(row.id, gate.reason, this.d.clock.now());
      if (closed.fallbackGroup !== null) await this.d.onHardBounceFallback(closed.fallbackGroup);
      this.d.log({ event: 'OUTBOX_SUPPRESSED', outboxId: row.id, reason: gate.reason });
      return 'SUPPRESSED';
    }
    if (row.channel !== 'EMAIL') {
      await store.markFailed(row.id, 'CHANNEL_NOT_WIRED');
      return 'FAILED';
    }
    const to = await this.addressOf(row);
    if (to === null || !isKnownTemplate(row.templateKey)) {
      await store.markFailed(row.id, to === null ? 'RECIPIENT_GONE' : 'TEMPLATE_INVALID');
      return 'FAILED';
    }
    let mailText: ReturnType<typeof renderTemplate>;
    try {
      mailText = renderTemplate(row.templateKey, row.locale, row.payload);
    } catch {
      await store.markFailed(row.id, 'TEMPLATE_INVALID');
      return 'FAILED';
    }
    if (mailText === null) {
      await store.markFailed(row.id, 'TEMPLATE_INVALID');
      return 'FAILED';
    }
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
      if (error instanceof MailDeliveryError && error.permanent) {
        const bounced = await store.hardBounce(row.id, this.d.clock.now());
        if (bounced.fallbackGroup !== null) await this.d.onHardBounceFallback(bounced.fallbackGroup);
        return 'BOUNCED_HARD';
      }
      const delay = row.attempts >= MAX_ATTEMPTS ? null : retryDelayMs(row.attempts);
      if (delay === null) {
        await store.markFailed(row.id, 'SEND_RETRIES_EXHAUSTED');
        return 'FAILED';
      }
      await store.requeue(row.id, 'SEND_TRANSIENT', new Date(this.d.clock.now().getTime() + delay));
      return 'REQUEUED';
    }
  }

  private async addressOf(row: OutboxRow): Promise<string | null> {
    if (row.recipientRole === 'APPLICANT')
      return row.applicantId === null ? null : this.d.store.applicantEmail(row.applicantId);
    return row.ciphertext === null ? null : this.d.sealing.open(row.ciphertext, row.id);
  }
}
