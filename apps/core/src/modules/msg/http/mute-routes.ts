import { z } from 'zod';
import { ApiError } from '@prometheus/contracts';
import { readBody } from '../../../http/body.js';
import type { RouteSpec } from '../../../http/context.js';
import { MuteOutcomeSchema, type ReminderMute } from '../app/reminder-mute.js';

const MuteRequest = z.strictObject({
  token: z.string().min(1).max(256),
  outcome: MuteOutcomeSchema.optional(),
});

/**
 * Public reminder mute (TC-19 F-32): `POST /api/v1/public/reminders/mute {token, outcome?}`. The stateless token IS the authorisation;
 * a forged, expired or unknown one is a uniform 404. Idempotent: the first call mutes even when `outcome` is skipped, a repeat is a no-op.
 */
export function muteRoutes(mute: ReminderMute): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/public/reminders/mute',
      audience: 'public',
      bodyLimitBytes: 1024,
      handler: async (c) => {
        const body = await readBody(c, MuteRequest);
        if ((await mute.muteByToken(body.token, body.outcome)) === 'INVALID') throw new ApiError('NOT_FOUND');
        return c.json({ muted: true });
      },
    },
  ];
}
