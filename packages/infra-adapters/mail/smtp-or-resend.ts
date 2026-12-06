import { createTransport, type Transporter } from 'nodemailer';
import { isPermanentRecipientRejection, type SmtpErrorShape } from './smtp-permanent.js';
import { MailDeliveryError, type MailTransportPort, type OutboundMail } from '@prometheus/infra-ports';

/**
 * Production outbound mail (ENG-T3 §1): SMTP (TLS required) or the Resend HTTP API. The only file that may import
 * `nodemailer`. Messages arrive fully rendered from verbatim COPY-U1 strings; nothing here composes copy.
 */

export interface SmtpOptions {
  readonly host: string;
  readonly port: number;
  readonly from: string;
  readonly auth: { readonly user: string; readonly pass: string } | undefined;
  /** `REQUIRED`: STARTTLS / implicit TLS mandatory. `NONE_LOCAL_ONLY`: plaintext to loopback / compose hosts only. */
  readonly tls: 'REQUIRED' | 'NONE_LOCAL_ONLY';
}

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1', 'mailpit']);

export class SmtpMailTransport implements MailTransportPort {
  private readonly transporter: Transporter;

  constructor(private readonly options: SmtpOptions) {
    if (options.tls === 'NONE_LOCAL_ONLY' && !LOCAL_HOSTS.has(options.host)) {
      throw new RangeError(`plaintext SMTP is only allowed to a local host, not ${options.host}`);
    }
    this.transporter = createTransport({
      host: options.host,
      port: options.port,
      secure: options.tls === 'REQUIRED' && options.port === 465,
      requireTLS: options.tls === 'REQUIRED',
      ignoreTLS: options.tls === 'NONE_LOCAL_ONLY',
      ...(options.auth === undefined ? {} : { auth: { user: options.auth.user, pass: options.auth.pass } }),
      connectionTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }

  async send(mail: OutboundMail): Promise<void> {
    try {
      await this.transporter.sendMail({
        from: this.options.from,
        to: mail.to,
        subject: mail.subject,
        html: mail.html,
        headers: { 'Content-Language': mail.language, 'X-Prometheus-Idempotency-Key': mail.idempotencyKey },
      });
    } catch (error) {
      // never the raw `response` (it echoes the recipient): the class and the reply code are enough to diagnose
      const shape: SmtpErrorShape = typeof error === 'object' && error !== null ? error : {};
      const reply = typeof shape.responseCode === 'number' ? ` ${shape.responseCode}` : '';
      throw new MailDeliveryError(
        `SMTP delivery failed (${error instanceof Error ? error.name : 'unknown'}${reply})`,
        {
          permanent: isPermanentRecipientRejection(shape, mail.to),
        },
      );
    }
  }

  close(): void {
    this.transporter.close();
  }
}

export class ResendMailTransport implements MailTransportPort {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly timeoutMs = 10_000,
  ) {}

  async send(mail: OutboundMail): Promise<void> {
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
          headers: { 'Content-Language': mail.language },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new MailDeliveryError(`Resend unreachable (${error instanceof Error ? error.name : 'unknown'})`);
    }
    // never permanent: a synchronous Resend error can be our payload, key, domain or capacity, not a recipient bounce
    if (!res.ok) throw new MailDeliveryError(`Resend refused the message (HTTP ${res.status})`);
  }
}
