import { createPrivateKey, X509Certificate } from 'node:crypto';
import type { SecretsPort } from '@prometheus/infra-ports';
import { SecretNotFoundError } from '@prometheus/infra-ports';
import { BootRefusal } from './refusal.js';

/** The two secrets every production listener reads (ruling P5b-4a): its leaf certificate (the chain, leaf first) and its private key, both PEM, issued by the stack CA for the service name. */
export const TLS_CERT_SECRET = 'http_tls_cert_pem';
export const TLS_KEY_SECRET = 'http_tls_key_pem';
export const TLS_SECRET_NAMES = [TLS_CERT_SECRET, TLS_KEY_SECRET] as const;

/** Validated PEM material for one listener. Only {@link loadListenerTls} and {@link validateListenerTls} make one. */
export interface ListenerTls {
  readonly cert: string;
  readonly key: string;
}

/** The leaf is missing, unreadable, expired, not yet valid, not the key's, or does not name this service: the process refuses to start (`HTTP_TLS_INVALID`). */
export class HttpTlsInvalidError extends BootRefusal {
  override readonly name = 'HttpTlsInvalidError';
  constructor(readonly reasons: readonly string[]) {
    super(['HTTP_TLS_INVALID'], reasons);
  }
}

/** The DNS names of the leaf's subjectAltName (the common name never counts: a certificate that names the service only there is refused). */
function dnsNames(cert: X509Certificate): readonly string[] {
  return (cert.subjectAltName ?? '')
    .split(/,\s*/)
    .filter((entry) => entry.startsWith('DNS:'))
    .map((entry) =>
      entry
        .slice(4)
        .replace(/^"(.*)"$/, '$1')
        .toLowerCase(),
    );
}

/** The pure rule: every reason the material cannot serve `serviceName` at `now`, and the material itself when there is none. Never echoes PEM text. */
export function validateListenerTls(input: {
  readonly cert: string;
  readonly key: string;
  readonly serviceName: string;
  readonly now: Date;
}): ListenerTls {
  const reasons: string[] = [];
  let leaf: X509Certificate | undefined;
  try {
    leaf = new X509Certificate(input.cert);
  } catch {
    reasons.push(`${TLS_CERT_SECRET}: not a PEM certificate`);
  }
  let key: ReturnType<typeof createPrivateKey> | undefined;
  try {
    key = createPrivateKey(input.key);
  } catch {
    reasons.push(`${TLS_KEY_SECRET}: not an unencrypted PEM private key`);
  }
  if (leaf !== undefined) {
    if (input.now < new Date(leaf.validFrom)) reasons.push(`${TLS_CERT_SECRET}: not valid yet`);
    if (input.now > new Date(leaf.validTo)) reasons.push(`${TLS_CERT_SECRET}: expired`);
    if (!dnsNames(leaf).includes(input.serviceName.toLowerCase()))
      reasons.push(`${TLS_CERT_SECRET}: subjectAltName does not name the service '${input.serviceName}'`);
    if (key !== undefined && !leaf.checkPrivateKey(key))
      reasons.push(`${TLS_KEY_SECRET}: does not belong to the certificate`);
  }
  if (reasons.length > 0) throw new HttpTlsInvalidError(reasons);
  return { cert: input.cert, key: input.key };
}

/** Reads both secrets through the port and validates them. A missing secret is `HTTP_TLS_INVALID` too; any other secrets failure (a mode that is too open) keeps its own code. */
export async function loadListenerTls(input: {
  readonly secrets: SecretsPort;
  readonly serviceName: string;
  readonly now?: Date;
}): Promise<ListenerTls> {
  const read = async (name: string): Promise<string | undefined> => {
    try {
      return await input.secrets.getSecret(name);
    } catch (error) {
      if (error instanceof SecretNotFoundError) return undefined;
      throw error;
    }
  };
  const [cert, key] = [await read(TLS_CERT_SECRET), await read(TLS_KEY_SECRET)];
  const missing = [
    ...(cert === undefined ? [`${TLS_CERT_SECRET}: missing`] : []),
    ...(key === undefined ? [`${TLS_KEY_SECRET}: missing`] : []),
  ];
  if (cert === undefined || key === undefined) throw new HttpTlsInvalidError(missing);
  return validateListenerTls({ cert, key, serviceName: input.serviceName, now: input.now ?? new Date() });
}
