import { readFileSync } from 'node:fs';
import type { JsonWebKeyInput } from 'node:crypto';

/** Mirrors `SANDBOX_JOB_DEADLINE_MS` of `@prometheus/contracts` (this app imports nothing from the monorepo; a test in core keeps them equal). */
export const DEFAULT_JOB_DEADLINE_MS = 120_000;

export type Jwk = JsonWebKeyInput['key'];

/** Runtime configuration of the doc-sandbox (all from the environment; nothing here is a secret except the PUBLIC job key). */
export interface SandboxConfig {
  readonly port: number;
  /** The PUBLIC half of the ES256 key that signs jobs (a JWK, mounted read-only). */
  readonly jobPublicJwk: Jwk;
  /** `host:port` pairs a presigned URL may point at (the object store on `sbx_internal`): any other host or port is refused. */
  readonly blobHosts: readonly string[];
  readonly clamdHost: string;
  readonly clamdPort: number;
  readonly jobsDir: string;
  /** Recycle the process after this many jobs (a long-lived parser accumulates state). */
  readonly recycleAfterJobs: number;
  /** Wall clock of ONE job. Past it every process group is killed, the caller is answered `PROCESSING_LIMIT` and the process exits. */
  readonly jobDeadlineMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SandboxConfig {
  const file = env['JOB_PUBLIC_JWK_FILE'];
  if (file === undefined || file === '') throw new Error('JOB_PUBLIC_JWK_FILE is required');
  const hosts = (env['BLOB_HOSTS'] ?? 'minio:9000')
    .split(',')
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  // the client waits deadline + 15 s on the contract constant: a longer sandbox deadline would answer after the client gave up (L-1)
  const jobDeadlineMs = Number(env['JOB_DEADLINE_MS'] ?? DEFAULT_JOB_DEADLINE_MS);
  if (!Number.isFinite(jobDeadlineMs) || jobDeadlineMs < 1 || jobDeadlineMs > DEFAULT_JOB_DEADLINE_MS)
    throw new Error(`JOB_DEADLINE_MS must be 1..${DEFAULT_JOB_DEADLINE_MS}`);
  return {
    port: Number(env['PORT'] ?? 8080),
    jobPublicJwk: JSON.parse(readFileSync(file, 'utf8')) as Jwk,
    blobHosts: hosts,
    clamdHost: env['CLAMD_HOST'] ?? 'clamd',
    clamdPort: Number(env['CLAMD_PORT'] ?? 3310),
    jobsDir: env['JOBS_DIR'] ?? '/jobs',
    recycleAfterJobs: Number(env['RECYCLE_AFTER_JOBS'] ?? 25),
    jobDeadlineMs,
  };
}
