/** RateLimitPort (ENG-T3 §3.2/§3.3): fixed-window counters in Valkey (ephemeral, never authoritative state). */
export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface RateLimitPort {
  /** Counts one hit on `key` within a `windowSeconds` window; denies once the count exceeds `limit`. */
  hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitDecision>;
  /** Reads `key`'s current window WITHOUT counting a hit (e.g. a tarpit of misses checked on every request). */
  peek(key: string, limit: number): Promise<RateLimitDecision>;
  /**
   * Starts a cooldown `key` for `ttlMs` (`SET key 1 PX ttl NX`): true when this call started it, false when it was
   * already running. ENG-T4 consult item 6: the first post-L0 lock miss of an applicant starts 3 s of 503 for them.
   */
  startCooldown(key: string, ttlMs: number): Promise<boolean>;
  /** Whether cooldown `key` is running. */
  cooldownActive(key: string): Promise<boolean>;
  /** Ends cooldown `key` now (a claim that turned out not to be needed is given back); a no-op when it is not running. */
  endCooldown(key: string): Promise<void>;
  close(): Promise<void>;
}
