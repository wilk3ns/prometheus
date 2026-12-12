import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '@prometheus/contracts';
import type { RateLimitPort } from '@prometheus/infra-ports';
import { readBody } from '../../../http/body.js';
import type { RouteSpec } from '../../../http/context.js';
import { MuteOutcomeSchema, type ReminderMute } from '../app/reminder-mute.js';

const MuteRequest = z.strictObject({
  token: z.string().min(1).max(256),
  outcome: MuteOutcomeSchema.optional(),
});

/** Per client (10 minutes) and per token (1 hour): a mailbox link is a bearer, so a replay or a guess loop is throttled before it reaches the database. */
export const MUTE_LIMITS = {
  perIp: { limit: 30, windowSeconds: 600 },
  perToken: { limit: 10, windowSeconds: 3_600 },
} as const;

export interface MuteRouteDeps {
  readonly rateLimit: RateLimitPort;
  /** An opaque, non-reversible reference of a client address (never the address itself). */
  readonly ipRef: (ip: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
}

/**
 * Public reminder mute (TC-19 F-32): `POST /api/v1/public/reminders/mute {token, outcome?}`. The stateless token IS the authorisation;
 * a forged, expired or unknown one is a uniform 404. Idempotent: the first call mutes even when `outcome` is skipped, a repeat is a no-op.
 * Rate limited per client and per token (a Valkey outage fails OPEN: an unsubscribe must never be refused because the limiter is down).
 */
export function muteRoutes(mute: ReminderMute, deps: MuteRouteDeps): RouteSpec[] {
  const within = async (key: string, budget: { limit: number; windowSeconds: number }) => {
    try {
      return await deps.rateLimit.hit(key, budget.limit, budget.windowSeconds);
    } catch {
      deps.log({ event: 'MUTE_RATE_LIMIT_STORE_DOWN', severity: 'P2' });
      return { allowed: true, retryAfterSeconds: 0 };
    }
  };
  return [
    {
      method: 'POST',
      path: '/api/v1/public/reminders/mute',
      audience: 'public',
      bodyLimitBytes: 1024,
      handler: async (c) => {
        const ip = c.get('clientIp') ?? 'unknown';
        const byIp = await within(`mute-ip:${deps.ipRef(ip)}`, MUTE_LIMITS.perIp);
        if (!byIp.allowed)
          throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: byIp.retryAfterSeconds });
        const body = await readBody(c, MuteRequest);
        const byToken = await within(
          `mute-token:${createHash('sha256').update(body.token).digest('hex').slice(0, 32)}`,
          MUTE_LIMITS.perToken,
        );
        if (!byToken.allowed)
          throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: byToken.retryAfterSeconds });
        if ((await mute.muteByToken(body.token, body.outcome)) === 'INVALID') throw new ApiError('NOT_FOUND');
        return c.json({ muted: true });
      },
    },
  ];
}
