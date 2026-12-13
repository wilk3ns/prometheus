import { z } from 'zod';
import { AdmissionSeason, DestinationCountry } from '@prometheus/contracts';
import { readQuery, refuseQuery } from '../../../http/body.js';
import type { AppContext, RouteSpec } from '../../../http/context.js';
import type { PublicReadThrottle } from '../../../http/public-read-throttle.js';
import {
  PUBLIC_PROGRAM_INDEX_DEFAULT_PAGE,
  PUBLIC_PROGRAM_INDEX_MAX_PAGE,
  PUBLIC_UNIVERSITIES_DEFAULT_PAGE,
  PUBLIC_UNIVERSITIES_MAX_PAGE,
  type PublicWikiService,
} from '../app/public-wiki-service.js';
import { PUBLIC_CACHE_CONTROL } from '../domain/public-view.js';

const CountriesQuery = z.strictObject({ season: AdmissionSeason.optional() });
const UniversitiesQuery = z.strictObject({
  country: DestinationCountry.optional(),
  after: z.string().min(1).max(100).optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PUBLIC_UNIVERSITIES_MAX_PAGE)
    .default(PUBLIC_UNIVERSITIES_DEFAULT_PAGE),
});
const ProgramIndexQuery = z.strictObject({
  after: z.string().min(1).max(100).optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PUBLIC_PROGRAM_INDEX_MAX_PAGE)
    .default(PUBLIC_PROGRAM_INDEX_DEFAULT_PAGE),
});
/** A path segment that can name a node: letters, digits, hyphens, dots and colons (a key such as `uni:bsc`, or a slug); anything else names nothing. */
const SLUG_OR_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

function cached(c: AppContext, body: unknown): Response {
  c.header('cache-control', PUBLIC_CACHE_CONTROL);
  return c.json(body);
}

/**
 * `GET /api/v1/wiki/{countries, universities, universities/:slugOrKey, programs/:slugOrKey}` (ENG-T7 M-0 item 3; `GET /wiki/programs` stays in `http/app.ts`). Public, read-only, cacheable at the edge
 * for 5 minutes (stale-while-revalidate 10): a `wiki_reader` view of ACTIVE, non-QUARANTINED nodes only. Every read counts against the caller's per-address budget first (R1: anonymous, so a flood is a 429).
 */
export function publicWikiRoutes(service: PublicWikiService, throttle: PublicReadThrottle): RouteSpec[] {
  const limited =
    (read: (c: AppContext) => Promise<Response>) =>
    async (c: AppContext): Promise<Response> => {
      await throttle.enforce(c, 'wiki');
      return read(c);
    };
  return [
    {
      method: 'GET',
      path: '/api/v1/wiki/countries',
      audience: 'public',
      handler: limited(async (c) => cached(c, await service.countries(readQuery(c, CountriesQuery).season))),
    },
    {
      method: 'GET',
      path: '/api/v1/wiki/universities',
      audience: 'public',
      handler: limited(async (c) => {
        const q = readQuery(c, UniversitiesQuery);
        return cached(c, await service.universities({ country: q.country, after: q.after, limit: q.limit }));
      }),
    },
    {
      method: 'GET',
      path: '/api/v1/wiki/program-index',
      audience: 'public',
      handler: limited(async (c) => cached(c, await service.programIndex(readQuery(c, ProgramIndexQuery)))),
    },
    {
      method: 'GET',
      path: '/api/v1/wiki/universities/:slugOrKey',
      audience: 'public',
      handler: limited(async (c) => cached(c, await service.university(segment(c)))),
    },
    {
      method: 'GET',
      path: '/api/v1/wiki/programs/:slugOrKey',
      audience: 'public',
      handler: limited(async (c) => cached(c, await service.program(segment(c)))),
    },
  ];
}

/** The slug routes take no query (the answer is a function of the path alone): a query string is refused, not ignored. */
function segment(c: AppContext): string {
  refuseQuery(c);
  const v = c.req.param('slugOrKey');
  return v !== undefined && SLUG_OR_KEY.test(v) ? v : '';
}
