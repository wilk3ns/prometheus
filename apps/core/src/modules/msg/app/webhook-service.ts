import type { TxScope } from '@prometheus/db';
import { parseDeliveryEvent, type DeliveryEvent } from '../domain/resend-events.js';
import { verifySvix, type SvixHeaders } from '../domain/svix.js';
import { verifyUnsubscribeToken } from '../domain/unsubscribe-token.js';
import { reportDeadRow } from './dead-row.js';
import type { DeadRowResult, MsgIncident, RecipientHasher, TemplateCatalog } from './ports.js';

export type ApplyOutcome =
  | { readonly kind: 'DUPLICATE' }
  | { readonly kind: 'UNKNOWN_MESSAGE' }
  /** The message was sent but the row has not recorded its provider id yet: nothing was ledgered, the provider must retry. */
  | { readonly kind: 'RETRY_LATER' }
  | {
      readonly kind: 'APPLIED';
      readonly dead?: DeadRowResult;
      readonly undelivered?: { readonly orderId: string; readonly roles: readonly string[] };
    };

/** What the first verified DELIVERED of a RECEIPT group triggers INSIDE the webhook transaction (VÕS §55: the stamp and its WORM proof). */
export interface DeliveryHooks {
  receiptDelivered(
    tx: TxScope,
    orderId: string,
    at: Date,
    recipients: number,
    groupKey: string,
  ): Promise<void>;
}

export interface DeliveryStore {
  applyEvent(
    event: Exclude<DeliveryEvent, { kind: 'IGNORED' }>,
    svixId: string,
    recipientHmac: string,
    now: Date,
    hooks: DeliveryHooks,
  ): Promise<ApplyOutcome>;
  unsubscribeEmail(applicantId: string): Promise<'WITHDRAWN' | 'NO_GRANT'>;
}

export class WebhookSignatureError extends Error {
  override readonly name = 'WebhookSignatureError';
  constructor() {
    super('webhook signature invalid');
  }
}

export interface WebhookDeps {
  readonly store: DeliveryStore;
  readonly hasher: RecipientHasher;
  readonly secret: string;
  readonly unsubscribeKey: Buffer;
  readonly clock: { now(): Date };
  readonly hooks: DeliveryHooks;
  readonly templates: TemplateCatalog;
  readonly onHardBounceFallback: (group: {
    readonly groupKey: string;
    readonly recipients: number;
  }) => Promise<void>;
  readonly log: (event: Record<string, unknown>) => void;
  readonly onIncident: (incident: MsgIncident) => Promise<void>;
}

/** Resend delivery webhooks and the one-click unsubscribe. Verification is on the RAW body; the matching is strictly `(provider_message_id, recipient_hmac)`. */
export class EmailWebhooks {
  constructor(private readonly d: WebhookDeps) {}

  /** Throws {@link WebhookSignatureError} (-> 401) for anything that is not a fresh, correctly signed, small delivery; otherwise the outcome (200). */
  async handle(
    rawBody: string,
    headers: SvixHeaders,
  ): Promise<'APPLIED' | 'DUPLICATE' | 'UNKNOWN_MESSAGE' | 'RETRY_LATER' | 'IGNORED'> {
    const now = this.d.clock.now();
    if (verifySvix(this.d.secret, headers, rawBody, Math.floor(now.getTime() / 1000)) !== 'OK')
      throw new WebhookSignatureError();
    const event = parseDeliveryEvent(rawBody);
    if (event.kind === 'IGNORED') return 'IGNORED';
    const outcome = await this.d.store.applyEvent(
      event,
      headers.id as string,
      this.d.hasher.hash(event.recipient),
      now,
      this.d.hooks,
    );
    if (outcome.kind === 'APPLIED' && outcome.dead !== undefined)
      await reportDeadRow(
        {
          templates: this.d.templates,
          log: this.d.log,
          onFallback: this.d.onHardBounceFallback,
          onIncident: this.d.onIncident,
        },
        outcome.dead,
      );
    if (
      outcome.kind === 'APPLIED' &&
      outcome.undelivered !== undefined &&
      outcome.undelivered.roles.length > 0
    ) {
      this.d.log({
        event: 'RECEIPT_RECIPIENT_UNDELIVERED',
        severity: 'P1',
        orderId: outcome.undelivered.orderId,
        roles: outcome.undelivered.roles,
      });
      await this.d.onIncident({
        code: 'RECEIPT_RECIPIENT_UNDELIVERED',
        orderId: outcome.undelivered.orderId,
        roles: outcome.undelivered.roles,
      });
    }
    return outcome.kind;
  }

  /** RFC 8058 one-click: a bad token is a uniform refusal; a valid one withdraws and suppresses synchronously. */
  async unsubscribe(token: string): Promise<'OK' | 'INVALID'> {
    const claims = verifyUnsubscribeToken(this.d.unsubscribeKey, token);
    if (claims === undefined) return 'INVALID';
    await this.d.store.unsubscribeEmail(claims.applicantId);
    return 'OK';
  }
}
