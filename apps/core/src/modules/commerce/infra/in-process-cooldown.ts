import type { RateLimitPort } from '@prometheus/infra-ports';

const MAX_ENTRIES = 10_000;

/**
 * The cooldown of a buyer who just lost the race for L0 (M-5), kept by each replica for itself: in the Valkey the ops-api shares, whoever holds that password could answer 503 to a chosen buyer for ever.
 * With several replicas a buyer may meet one more lock miss per replica. It answers for ONE length of cooldown, so the entries end in the order they began and the oldest is always first.
 */
export class InProcessCooldown implements Pick<RateLimitPort, 'startCooldown' | 'cooldownActive'> {
  private readonly until = new Map<string, number>();

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly maxEntries = MAX_ENTRIES,
  ) {}

  startCooldown(key: string, ttlMs: number): Promise<boolean> {
    if (this.running(key)) return Promise.resolve(false);
    this.until.delete(key);
    this.makeRoom();
    this.until.set(key, this.now() + ttlMs);
    return Promise.resolve(true);
  }

  cooldownActive(key: string): Promise<boolean> {
    return Promise.resolve(this.running(key));
  }

  private running(key: string): boolean {
    return (this.until.get(key) ?? 0) > this.now();
  }

  /** Forgets what is over, and the oldest running one when the map is full: that buyer may meet one more lock miss, and the memory of the process stays bounded. */
  private makeRoom(): void {
    for (const [key, until] of this.until) {
      if (until > this.now() && this.until.size < this.maxEntries) return;
      this.until.delete(key);
    }
  }
}
