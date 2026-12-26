// RUNS INSIDE A CONTAINER (bundled by `bundle.ts`, piped to `node -`; never part of an image): what the jobs of the CLI share. A job gets its request as ONE constant in front of its script (never argv,
// never the environment), reads its secrets from the volume mounted at /run/prometheus/secrets, reaches Postgres over TLS with the stack CA, prints JSON lines and never a secret.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

declare const PROMETHEUS_JOB: unknown;

export const jobRequest = <T>(): T => PROMETHEUS_JOB as T;

export const secret = (name: string): string =>
  readFileSync(join('/run/prometheus/secrets', name), 'utf8').trim();

export const postgresOptions = (password: string, applicationName: string) =>
  ({
    host: 'postgres',
    port: 5432,
    database: 'prometheus',
    password,
    sslmode: 'verify-full',
    caPath: '/run/prometheus/pki/stack-ca.pem',
    applicationName,
    maxConnections: 1,
  }) as const;

export const emit = (line: Record<string, unknown>): void => {
  console.log(JSON.stringify(line));
};
