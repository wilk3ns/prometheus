import type { SandboxJobRequest, SandboxJobResponse } from '@prometheus/contracts';

/**
 * The only way apps/core reaches the air-gapped doc-sandbox (ADR-003 / ADR-019). The adapter signs every job (ES256) and
 * transports it; core never parses an untrusted file, it only receives the sandbox's measured, schema-validated verdict.
 */
export interface SandboxClientPort {
  /** Runs one job to completion. Throws {@link SandboxBusyError} on `503 SANDBOX_BUSY`, {@link SandboxUnavailableError} otherwise. */
  runJob(request: SandboxJobRequest): Promise<SandboxJobResponse>;
}

/** The single sandbox worker is busy (`concurrency = 1`): retry after `retryAfterSeconds`. */
export class SandboxBusyError extends Error {
  override readonly name = 'SandboxBusyError';
  constructor(readonly retryAfterSeconds: number) {
    super('doc-sandbox is busy');
  }
}

/** Transport failure, an unauthenticated / stale job, or a response that does not match the contract. */
export class SandboxUnavailableError extends Error {
  override readonly name = 'SandboxUnavailableError';
}
