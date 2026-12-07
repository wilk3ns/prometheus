import { createHmac, randomUUID } from 'node:crypto';
import type { MailSendResult, MailTransportPort, OutboundMail } from '@prometheus/infra-ports/mail';

/**
 * LOCAL ONLY: what Resend would send back. `signedMailEvent` builds a Svix-signed delivery event (the same HMAC scheme the msg module
 * verifies; written out here because adapters never import a core module). `SigningMailFake` wraps the local transport: after every accepted
 * message it posts `email.delivered` to the core's webhook route, or a Permanent `email.bounced` when the recipient matches
 * `^bounce\+.*@example\.test$` (MAIL_FAKE_EVENTS=auto, the default of the local profile; `off` disables it).
 */
export type MailEventType =
  'email.sent' | 'email.delivered' | 'email.bounced' | 'email.complained' | 'email.delivery_delayed';

export interface SignedMailEvent {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

export function signedMailEvent(
  secret: string,
  type: MailEventType,
  providerMessageId: string,
  to: string,
  bounce?: { readonly type: 'Permanent' | 'Transient'; readonly subType?: string },
  now: Date = new Date(),
): SignedMailEvent {
  const body = JSON.stringify({
    type,
    data: { email_id: providerMessageId, to: [to], ...(bounce === undefined ? {} : { bounce }) },
  });
  const id = `msg_${randomUUID()}`;
  const ts = Math.floor(now.getTime() / 1000);
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'svix-id': id,
      'svix-timestamp': String(ts),
      'svix-signature': `v1,${sig}`,
    },
  };
}

export const FAKE_BOUNCE_RECIPIENT = /^bounce\+.*@example\.test$/i;

export class SigningMailFake implements MailTransportPort {
  constructor(
    private readonly inner: MailTransportPort,
    private readonly target: { readonly webhookUrl: string; readonly secret: string },
    private readonly post: (url: string, event: SignedMailEvent) => Promise<unknown> = (url, e) =>
      fetch(url, { method: 'POST', headers: e.headers, body: e.body }),
  ) {}

  async send(mail: OutboundMail): Promise<MailSendResult> {
    const result = await this.inner.send(mail);
    const bounced = FAKE_BOUNCE_RECIPIENT.test(mail.to);
    const event = signedMailEvent(
      this.target.secret,
      bounced ? 'email.bounced' : 'email.delivered',
      result.providerMessageId,
      mail.to,
      bounced ? { type: 'Permanent', subType: 'General' } : undefined,
    );
    // fire and forget, after the provider answered: the real provider's webhook is asynchronous too
    setTimeout(() => void this.post(this.target.webhookUrl, event).catch(() => undefined), 200).unref();
    return result;
  }
}
