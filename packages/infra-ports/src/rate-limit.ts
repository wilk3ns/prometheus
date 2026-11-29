/** RateLimitPort (ENG-T3 §3.2/§3.3): fixed-window counters in Valkey (ephemeral, never authoritative state). */
export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface RateLimitPort {
  /** Counts one hit on `key` within a `windowSeconds` window; denies once the count exceeds `limit`. */
  hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitDecision>;
  close(): Promise<void>;
}
