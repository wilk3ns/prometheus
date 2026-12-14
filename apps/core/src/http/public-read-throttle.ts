import { isIPv4, isIPv6 } from 'node:net';
import { ApiError } from '@prometheus/contracts';
import type { RateLimitPort } from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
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
  /** `/api/v1/public/campaign`: one database read per call. */
  campaign: { limit: 120, windowSeconds: 60 },
} as const satisfies Readonly<Record<string, PublicReadBudget>>;

/** How often the store-outage line may repeat. */
const OUTAGE_LOG_WINDOW_MS = 60_000;

export type PublicReadBucket = keyof typeof PUBLIC_READ_BUDGETS;

/**
 * The address a budget is counted against. An IPv4 address is its own bucket. One IPv6 subscriber holds at least a /64 (RFC 6177 and every residential or cloud allocation), so counting per full address would give
 * one client 2^64 buckets: IPv6 is keyed by its /64 prefix, and an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) by the IPv4 address it carries. Anything that is no IP literal is kept as it is (the opaque ref hides it).
 */
export function throttleAddress(ip: string): string {
  const bare = (ip.split('%')[0] ?? ip).toLowerCase();
  if (!isIPv6(bare)) return isIPv4(ip) ? ip : bare;
  let text = bare;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (tail !== undefined) {
    const o = tail.split('.').map(Number);
    text = `${text.slice(0, -tail.length)}${(((o[0] ?? 0) << 8) | (o[1] ?? 0)).toString(16)}:${(((o[2] ?? 0) << 8) | (o[3] ?? 0)).toString(16)}`;
  }
  const [head = '', rest] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = rest === undefined || rest === '' ? [] : rest.split(':');
  const groups =
    rest === undefined
      ? left
      : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  const hextets = groups.map((g) => Number.parseInt(g, 16));
  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff)
    return `${(hextets[6] ?? 0) >> 8}.${(hextets[6] ?? 0) & 255}.${(hextets[7] ?? 0) >> 8}.${(hextets[7] ?? 0) & 255}`;
  return `${hextets
    .slice(0, 4)
    .map((h) => h.toString(16))
    .join(':')}::/64`;
}

/** Counts one anonymous read of `bucket` for the caller's address and throws a 429 problem once the budget is spent. */
export interface PublicReadThrottle {
  enforce(c: AppContext, bucket: PublicReadBucket): Promise<void>;
}

export interface PublicReadThrottleDeps {
  readonly rateLimit: RateLimitPort;
  /** An opaque, non-reversible reference of a client address (never the address itself). */
  readonly ipRef: (ip: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
  /** The log-once window of a store outage. */
  readonly clock: ClockPort;
}

/**
 * The per-address throttle of the anonymous read routes (the same `RateLimitPort` window the mute and pay routes use). A Valkey outage fails OPEN: the data is public and the CDN still answers; the outage is a P2
 * log line, not a reason to refuse every visitor.
 */
export function publicReadThrottle(deps: PublicReadThrottleDeps): PublicReadThrottle {
  /** One P2 line per window while the store is down: an outage under load must not become a log flood on top of it. */
  let lastOutageLog = Number.NEGATIVE_INFINITY;
  return {
    async enforce(c, bucket) {
      const budget = PUBLIC_READ_BUDGETS[bucket];
      let decision: { allowed: boolean; retryAfterSeconds: number };
      try {
        decision = await deps.rateLimit.hit(
          `public-read:${bucket}:${deps.ipRef(throttleAddress(c.get('clientIp') ?? 'unknown'))}`,
          budget.limit,
          budget.windowSeconds,
        );
      } catch {
        const now = deps.clock.now().getTime();
        if (now - lastOutageLog >= OUTAGE_LOG_WINDOW_MS) {
          lastOutageLog = now;
          deps.log({ event: 'PUBLIC_READ_RATE_LIMIT_STORE_DOWN', severity: 'P2' });
        }
        return;
      }
      if (!decision.allowed)
        throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: decision.retryAfterSeconds });
    },
  };
}
