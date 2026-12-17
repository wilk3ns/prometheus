import { createHash } from 'node:crypto';
import { createTransport, type Transporter } from 'nodemailer';
import { readFileSync } from 'node:fs';
import { isPermanentRecipientRejection, type SmtpErrorShape } from '../mail/smtp-permanent.js';
import {
  MailDeliveryError,
  type MailSendResult,
  type MailTransportPort,
  type OutboundMail,
} from '@prometheus/infra-ports/mail';

/**
 * Outbound mail over SMTP (ADR-S-T8-02 `smtp`): TLS is required on every deployed relay (STARTTLS, or implicit TLS on 465), optionally against a private CA
 * (the stack CA, for the rehearsal mail sink). The plaintext mode exists for the developer machine's Mailpit alone and is reachable only through the wrapper in
 * `local/mailpit.ts`. The only file that may import `nodemailer`. Messages arrive fully rendered from verbatim COPY-U1 strings; nothing here composes copy.
 */

export interface SmtpOptions {
  readonly host: string;
  readonly port: number;
  readonly from: string;
  readonly auth: { readonly user: string; readonly pass: string } | undefined;
  /** `REQUIRED`: STARTTLS / implicit TLS mandatory. `NONE_LOCAL_ONLY`: plaintext to loopback / compose hosts only. */
  readonly tls: 'REQUIRED' | 'NONE_LOCAL_ONLY';
  /** A private CA to trust for the relay's certificate (with `tls: 'REQUIRED'`). */
  readonly caPath?: string;
  /** The prefix of the provider message id this transport reports (`smtp` by default; the dev wrapper keeps `local`). */
  readonly providerIdPrefix?: string;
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
      ...(options.caPath === undefined || options.tls !== 'REQUIRED'
        ? {}
        : { tls: { ca: readFileSync(options.caPath) } }),
      connectionTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }

  async send(mail: OutboundMail): Promise<MailSendResult> {
    try {
      await this.transporter.sendMail({
        from: this.options.from,
        to: mail.to,
        subject: mail.subject,
        html: mail.html,
        headers: {
          'Content-Language': mail.language,
          'X-Prometheus-Idempotency-Key': mail.idempotencyKey,
          ...(mail.listUnsubscribeUrl === undefined
            ? {}
            : {
                'List-Unsubscribe': `<${mail.listUnsubscribeUrl}>`,
                'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
              }),
        },
      });
      // one outbox row is one recipient is one provider call, so the id is derived from the idempotency key (stable across a retry)
      return {
        providerMessageId: `${this.options.providerIdPrefix ?? 'smtp'}_${createHash('sha256').update(mail.idempotencyKey).digest('hex').slice(0, 32)}`,
      };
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
