import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A throwaway PKI built with the `openssl` CLI (present on every developer machine and CI runner): a stack CA, a leaf signed by it, and a second CA that the edge does NOT trust. Never a
 * real credential: every key lives in a temp directory of the test and is deleted with it.
 */
const run = (args: string[], cwd: string): void => {
  execFileSync('openssl', args, {
    cwd,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
};

export interface Pki {
  readonly caPem: string;
  /** Issue a leaf for the given DNS names, signed by the CA of this PKI. */
  leaf(name: string, dns: readonly string[], days?: number): { cert: string; key: string };
}

export function createPki(dir: string, label: string): Pki {
  mkdirSync(dir, { recursive: true });
  run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${label}-ca.key`], dir);
  run(
    [
      'req',
      '-x509',
      '-new',
      '-key',
      `${label}-ca.key`,
      '-sha256',
      '-days',
      '2',
      '-subj',
      `/CN=${label} test CA`,
      '-out',
      `${label}-ca.pem`,
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ],
    dir,
  );
  return {
    caPem: join(dir, `${label}-ca.pem`),
    leaf(name, dns, days = 2) {
      const key = join(dir, `${label}-${name}.key`);
      const csr = join(dir, `${label}-${name}.csr`);
      const cert = join(dir, `${label}-${name}.pem`);
      const ext = join(dir, `${label}-${name}.ext`);
      writeFileSync(
        ext,
        `subjectAltName=${dns.map((d) => `DNS:${d}`).join(',')}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`,
      );
      run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', key], dir);
      run(['req', '-new', '-key', key, '-subj', `/CN=${name}`, '-out', csr], dir);
      run(
        [
          'x509',
          '-req',
          '-in',
          csr,
          '-CA',
          `${label}-ca.pem`,
          '-CAkey',
          `${label}-ca.key`,
          '-CAcreateserial',
          '-days',
          String(days),
          '-sha256',
          '-extfile',
          ext,
          '-out',
          cert,
        ],
        dir,
      );
      chmodSync(key, 0o400);
      return { cert, key };
    },
  };
}
