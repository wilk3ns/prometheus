import { SmtpMailTransport } from '../smtp/index.js';

/** LOCAL ONLY: plaintext SMTP to the compose Mailpit service (SMTP 1025, HTTP API 8025). */
export function mailpitTransport(host: string, port: number): SmtpMailTransport {
  return new SmtpMailTransport({
    host,
    port,
    from: 'Prometheus (local) <no-reply@prometheus.local>',
    auth: undefined,
    tls: 'NONE_LOCAL_ONLY',
    providerIdPrefix: 'local',
  });
}
