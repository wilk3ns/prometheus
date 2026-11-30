import { z } from 'zod';
import { FitTier, Iso2 } from '@prometheus/contracts';
import { pathId, readBody, readQuery } from '../../../http/body.js';
import { principal, replayPick, type RouteSpec } from '../../../http/context.js';
import type { PersistedMatchesService } from '../app/persisted-matches.js';

/** `GET /api/v1/matches`, `POST /api/v1/matches/:id/shortlist` (ENG-T3 §5; gated, scoped by jwt.sub). */
const ListQuery = z.strictObject({
  fit_tier: FitTier.optional(),
  country: Iso2.optional(),
  shortlisted_only: z.enum(['true', 'false']).optional(),
});

const ShortlistRequest = z.strictObject({ on: z.boolean() });

export function matchingRoutes(service: PersistedMatchesService): RouteSpec[] {
  return [
    {
      method: 'GET',
      path: '/api/v1/matches',
      audience: 'app',
      handler: async (c) => {
        const q = readQuery(c, ListQuery);
        return c.json(
          await service.list(principal(c).applicantId, {
            fitTier: q.fit_tier,
            country: q.country,
            shortlistedOnly: q.shortlisted_only === 'true',
          }),
        );
      },
    },
    {
      method: 'POST',
      path: '/api/v1/matches/:id/shortlist',
      audience: 'app',
      idempotent: true,
      replayView: replayPick('match_id', 'is_shortlisted'),
      handler: async (c) => {
        const id = pathId(c, 'id');
        const body = await readBody(c, ShortlistRequest);
        return c.json(await service.shortlist(principal(c).applicantId, id, body.on));
      },
    },
  ];
}
