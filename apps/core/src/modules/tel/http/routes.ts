import {
  ParentSessionRequest,
  PrivacyPatchRequest,
  TELEMETRY_MAX_BODY_BYTES,
  TelemetryBatch,
} from '@prometheus/contracts';
import { readBody } from '../../../http/body.js';
import { principal, type RouteSpec } from '../../../http/context.js';
import type { TelemetryService } from '../app/telemetry-service.js';

export interface TelemetryRouteDeps {
  readonly service: TelemetryService;
  /** The applicant a bearer token names, when it is valid; never an error (an anonymous visitor is a visitor). */
  readonly identify: (authorization: string | undefined) => Promise<string | undefined>;
  /** The country the trusted edge reports for the request. */
  readonly country: (header: (name: string) => string | undefined) => string | undefined;
}

/**
 * `POST /api/v1/telemetry/events` (public: a landing page has no session; > 16 KB is 413, > 20 events or a malformed one is 400),
 * `POST /api/v1/telemetry/parent-session` (a parent's pay-link token buys the opaque nonce their page sends as `x-ptn`),
 * `PATCH /api/v1/me/privacy` (the `analytics_opt_out` switch).
 * The ingest answers 204 for an accepted batch and for a dropped one alike: a visitor cannot tell the two apart.
 */
export function telemetryRoutes(deps: TelemetryRouteDeps): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/telemetry/events',
      audience: 'public',
      bodyLimitBytes: TELEMETRY_MAX_BODY_BYTES,
      handler: async (c) => {
        const batch = await readBody(c, TelemetryBatch);
        await deps.service.ingest(batch, {
          applicantId: await deps.identify(c.req.header('authorization')),
          parentNonce: c.req.header('x-ptn'),
          countryIso2: deps.country((name) => c.req.header(name)),
          globalPrivacyControl: c.req.header('sec-gpc') === '1',
          ip: c.get('clientIp') ?? 'unknown',
        });
        return c.body(null, 204);
      },
    },
    {
      method: 'POST',
      path: '/api/v1/telemetry/parent-session',
      audience: 'pay',
      bodyLimitBytes: 2 * 1024,
      handler: async (c) => {
        const body = await readBody(c, ParentSessionRequest);
        return c.json({
          ptn: await deps.service.mintParentNonce(c.get('clientIp') ?? 'unknown', body.token),
        });
      },
    },
    {
      method: 'PATCH',
      path: '/api/v1/me/privacy',
      audience: 'app',
      bodyLimitBytes: 1024,
      handler: async (c) => {
        const { applicantId } = principal(c);
        const body = await readBody(c, PrivacyPatchRequest);
        await deps.service.setOptOut(applicantId, body.analytics_opt_out);
        return c.json({ analytics_opt_out: body.analytics_opt_out });
      },
    },
  ];
}
