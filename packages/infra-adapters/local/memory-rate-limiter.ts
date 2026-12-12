import type { RateLimitDecision, RateLimitPort } from '@prometheus/infra-ports';

/** In-process fixed-window `RateLimitPort` for tests and single-process fakes; the clock is injectable so a window can be crossed deterministically. */
export class MemoryRateLimiter implements RateLimitPort {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private readonly cooldowns = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string): { count: number; resetAt: number } | undefined {
    const w = this.windows.get(key);
    if (w === undefined || w.resetAt <= this.now()) return undefined;
    return w;
  }

  hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitDecision> {
    const w = this.live(key) ?? { count: 0, resetAt: this.now() + windowSeconds * 1000 };
    w.count += 1;
    this.windows.set(key, w);
    return Promise.resolve(this.decide(w, limit));
  }

  peek(key: string, limit: number): Promise<RateLimitDecision> {
    const w = this.live(key);
    return Promise.resolve(w === undefined ? { allowed: true, retryAfterSeconds: 0 } : this.decide(w, limit));
  }

  startCooldown(key: string, ttlMs: number): Promise<boolean> {
    const until = this.cooldowns.get(key);
    if (until !== undefined && until > this.now()) return Promise.resolve(false);
    this.cooldowns.set(key, this.now() + ttlMs);
    return Promise.resolve(true);
  }

  cooldownActive(key: string): Promise<boolean> {
    return Promise.resolve((this.cooldowns.get(key) ?? 0) > this.now());
  }

  endCooldown(key: string): Promise<void> {
    this.cooldowns.delete(key);
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  private decide(w: { count: number; resetAt: number }, limit: number): RateLimitDecision {
    return w.count <= limit
      ? { allowed: true, retryAfterSeconds: 0 }
      : { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((w.resetAt - this.now()) / 1000)) };
  }
}
