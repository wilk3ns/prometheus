/**
 * The cluster-wide claim of a scheduled job of the core: N replicas sweep, one of them runs the job per period. It lives in the core's own table (`ops.core_job_claim`, migration 0046) and not in the Valkey
 * the ops-api shares: whoever holds that password could otherwise keep the breakers, or any other job, from ever running.
 */
export interface JobClaimPort {
  /** Claims `job` for `ttlMs`: true for exactly one caller until that time has passed. */
  claim(job: string, ttlMs: number): Promise<boolean>;
  /** Gives back the claim THIS caller took and could not use, so the next sweep runs the job again at once. */
  release(job: string): Promise<void>;
}
