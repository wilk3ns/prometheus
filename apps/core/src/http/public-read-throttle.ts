import { ApiError } from '@prometheus/contracts';
import type { RateLimitPort } from '@prometheus/infra-ports';
import type { AppContext } from './context.js';

/** A fixed window per client address: how many reads of one bucket an anonymous client may make. The CDN answers the common read, so this is the budget of the requests that reach the origin. */
export interface PublicReadBudget {
  readonly limit: number;
  readonly windowSeconds: number;
}

/** R1: the anonymous read routes cost database reads on a cache miss; a flood from one address is a 429 before it reaches the pool. */
export const PUBLIC_READ_BUDGETS = {
  /** `/api/v1/wiki/*`: a crawler or a server-side render of a page set. */
  wiki: { limit: 300, windowSeconds: 60 },
  /** `/api/v1/public/price-quote`: two database reads per call. */
  priceQuote: { limit: 120, windowSeconds: 60 },
} as const satisfies Readonly<Record<string, PublicReadBudget>>;

export type PublicReadBucket = keyof typeof PUBLIC_READ_BUDGETS;

/** Counts one anonymous read of `bucket` for the caller's address and throws a 429 problem once the budget is spent. */
export interface PublicReadThrottle {
  enforce(c: AppContext, bucket: PublicReadBucket): Promise<void>;
}

export interface PublicReadThrottleDeps {
  readonly rateLimit: RateLimitPort;
  /** An opaque, non-reversible reference of a client address (never the address itself). */
  readonly ipRef: (ip: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
}

/**
 * The per-address throttle of the anonymous read routes (the same `RateLimitPort` window the mute and pay routes use). A Valkey outage fails OPEN: the data is public and the CDN still answers; the outage is a P2
 * log line, not a reason to refuse every visitor.
 */
export function publicReadThrottle(deps: PublicReadThrottleDeps): PublicReadThrottle {
  return {
    async enforce(c, bucket) {
      const budget = PUBLIC_READ_BUDGETS[bucket];
      let decision: { allowed: boolean; retryAfterSeconds: number };
      try {
        decision = await deps.rateLimit.hit(
          `public-read:${bucket}:${deps.ipRef(c.get('clientIp') ?? 'unknown')}`,
          budget.limit,
          budget.windowSeconds,
        );
      } catch {
        deps.log({ event: 'PUBLIC_READ_RATE_LIMIT_STORE_DOWN', severity: 'P2' });
        return;
      }
      if (!decision.allowed)
        throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: decision.retryAfterSeconds });
    },
  };
}
