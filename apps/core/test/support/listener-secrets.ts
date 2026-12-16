import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A secrets directory a production entry will read on Linux: owner-only files (0400), strong enough names, and, unless asked otherwise, a throwaway self-signed leaf for the service (the entry
 * checks validity, key, and name, never the chain: the edge and the callers verify the chain). Built with the `openssl` CLI every developer machine and CI runner has; nothing here is a credential.
 */
export interface LeafOptions {
  /** The DNS name in the subjectAltName (default: the service). */
  readonly dns?: string;
  /** Use another leaf's key with this certificate. */
  readonly foreignKey?: boolean;
}

const run = (args: string[], cwd: string): void => {
  execFileSync('openssl', args, {
    cwd,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
};

function leaf(dir: string, label: string, dns: string): { cert: string; key: string } {
  run(
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '2',
      '-subj',
      `/CN=${label}`,
      '-addext',
      `subjectAltName=DNS:${dns}`,
      '-keyout',
      `${label}.key`,
      '-out',
      `${label}.pem`,
    ],
    dir,
  );
  return {
    cert: readFileSync(join(dir, `${label}.pem`), 'utf8'),
    key: readFileSync(join(dir, `${label}.key`), 'utf8'),
  };
}

export function secretsDirFor(
  service: string,
  files: Readonly<Record<string, string>>,
  tls: false | LeafOptions = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), `prom-secrets-${service}-`));
  const put = (name: string, value: string): void => {
    writeFileSync(join(dir, name), value, { mode: 0o400 });
    chmodSync(join(dir, name), 0o400);
  };
  for (const [name, value] of Object.entries(files)) put(name, value);
  if (tls !== false) {
    const own = leaf(dir, `${service}-leaf`, tls.dns ?? service);
    const key = tls.foreignKey === true ? leaf(dir, `${service}-other`, service).key : own.key;
    put('http_tls_cert_pem', own.cert);
    put('http_tls_key_pem', key);
  }
  return dir;
}

/** A value that passes the strength rule (`MIN_STRONG_SECRET_CHARS`) and is not a placeholder. */
export const STRONG = 'Kf3vQ8mZx2LrT7yBn5WcD9aHj4EuP6sG1oXtV0iRqMk';
