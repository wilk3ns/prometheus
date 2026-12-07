import {
  MailDeliveryError,
  type MailSendResult,
  type MailTransportPort,
  type OutboundMail,
} from '@prometheus/infra-ports';

/**
 * Production outbound mail (TC-19 F-19): the Resend HTTP API only. Messages arrive fully rendered from verbatim COPY-U1 strings; nothing
 * here composes copy. The response carries the provider message id the delivery webhooks are matched on.
 */
export class ResendMailTransport implements MailTransportPort {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly timeoutMs = 10_000,
  ) {}

  async send(mail: OutboundMail): Promise<MailSendResult> {
    let res: Response;
    try {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
          'idempotency-key': mail.idempotencyKey,
        },
        body: JSON.stringify({
          from: this.from,
          to: [mail.to],
          subject: mail.subject,
          html: mail.html,
          headers: {
            'Content-Language': mail.language,
            ...(mail.listUnsubscribeUrl === undefined
              ? {}
              : {
                  'List-Unsubscribe': `<${mail.listUnsubscribeUrl}>`,
                  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
                }),
          },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new MailDeliveryError(`Resend unreachable (${error instanceof Error ? error.name : 'unknown'})`);
    }
    // never permanent: a synchronous Resend error can be our payload, key, domain or capacity, not a recipient bounce
    if (!res.ok) throw new MailDeliveryError(`Resend refused the message (HTTP ${res.status})`);
    const id = await readId(res);
    // an accepted message without an id cannot be matched to its webhooks: transient, the dispatcher retries under the same idempotency key
    if (id === undefined) throw new MailDeliveryError('Resend accepted the message without an id');
    return { providerMessageId: id };
  }
}

async function readId(res: Response): Promise<string | undefined> {
  try {
    const body: unknown = await res.json();
    if (typeof body !== 'object' || body === null || !('id' in body)) return undefined;
    const id = (body as { readonly id: unknown }).id;
    return typeof id === 'string' && id.length >= 1 && id.length <= 128 ? id : undefined;
  } catch {
    return undefined;
  }
}
