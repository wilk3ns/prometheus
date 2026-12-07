/**
 * MailTransportPort (ENG-T3 §3.2): outbound transactional email only (Students use their own inbox; no inbound
 * MX). The message is already rendered from verbatim COPY-U1 strings by the caller; transports never compose copy.
 */
export interface OutboundMail {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly language: 'az' | 'ru' | 'en';
  /** Stable id for provider-side de-duplication (e.g. the OTP challenge id). */
  readonly idempotencyKey: string;
  /** Adds `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058): every MARKETING email carries one. */
  readonly listUnsubscribeUrl?: string;
}

/** What the provider answered: the id the delivery webhooks are matched on (`msg.outbox.provider_message_id`). */
export interface MailSendResult {
  readonly providerMessageId: string;
}

export class MailDeliveryError extends Error {
  override readonly name = 'MailDeliveryError';
  /** True only for a permanent recipient rejection (5xx hard bounce); outages and 4xx are transient (M-l). */
  readonly permanent: boolean;

  constructor(message: string, options?: { readonly permanent?: boolean; readonly cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.permanent = options?.permanent ?? false;
  }
}

export interface MailTransportPort {
  /** @throws MailDeliveryError when the provider did not accept the message. */
  send(mail: OutboundMail): Promise<MailSendResult>;
}
