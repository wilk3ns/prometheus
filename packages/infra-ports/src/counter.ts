/**
 * CounterPort: an integer counter with a TTL in Valkey (ephemeral, NEVER authoritative). The counselor's daily spend fast path (TC-19 F-12.6:
 * `INCRBY counselor:spend:{yyyymmdd}` in micros) is its one user; the authoritative figure is the ledger sum `WF-15` computes.
 */
export interface CounterPort {
  /** Adds `delta` (>= 0) and returns the new value; the key expires `ttlSeconds` after the FIRST increment. */
  incrBy(key: string, delta: number, ttlSeconds: number): Promise<number>;
  /** The current value (0 when absent or expired). */
  get(key: string): Promise<number>;
  close(): Promise<void>;
}
