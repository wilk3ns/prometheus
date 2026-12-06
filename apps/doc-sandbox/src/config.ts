import { readFileSync } from 'node:fs';
import type { JsonWebKeyInput } from 'node:crypto';

export type Jwk = JsonWebKeyInput['key'];

/** Runtime configuration of the doc-sandbox (all from the environment; nothing here is a secret except the PUBLIC job key). */
export interface SandboxConfig {
  readonly port: number;
  /** The PUBLIC half of the ES256 key that signs jobs (a JWK, mounted read-only). */
  readonly jobPublicJwk: Jwk;
  /** Hosts a presigned URL may point at (the object store on `sbx_internal`): everything else fails to resolve. */
  readonly blobHosts: readonly string[];
  readonly clamdHost: string;
  readonly clamdPort: number;
  readonly jobsDir: string;
  /** Recycle the process after this many jobs (a long-lived parser accumulates state). */
  readonly recycleAfterJobs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SandboxConfig {
  const file = env['JOB_PUBLIC_JWK_FILE'];
  if (file === undefined || file === '') throw new Error('JOB_PUBLIC_JWK_FILE is required');
  const hosts = (env['BLOB_HOSTS'] ?? 'minio')
    .split(',')
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  return {
    port: Number(env['PORT'] ?? 8080),
    jobPublicJwk: JSON.parse(readFileSync(file, 'utf8')) as Jwk,
    blobHosts: hosts,
    clamdHost: env['CLAMD_HOST'] ?? 'clamd',
    clamdPort: Number(env['CLAMD_PORT'] ?? 3310),
    jobsDir: env['JOBS_DIR'] ?? '/jobs',
    recycleAfterJobs: Number(env['RECYCLE_AFTER_JOBS'] ?? 25),
  };
}
