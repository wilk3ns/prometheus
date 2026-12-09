import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { AdmissionSeason, ApiError, ApplicantMatchInput, Iso2 } from '@prometheus/contracts';
import type { EdgeContextPort } from '@prometheus/infra-ports';
import {
  commerceRoutes,
  type CheckoutService,
  type PayService,
  type PostPaymentService,
  type StripeWebhooks,
} from '../modules/commerce/index.js';
import {
  authenticate,
  identityRoutes,
  type SignedInHook,
  idempotency,
  isProfileGateExempt,
  requireCompletedProfile,
  type AccessTokenPort,
  type AuthService,
  type IdempotencyStore,
  type IdentityStore,
  type ProfileService,
} from '../modules/identity/index.js';
import { applicationRoutes, type CorrectionService, type Stage6Service } from '../modules/apps/index.js';
import { intakeRoutes, type IntakeService, type VoiceWebhooks } from '../modules/intake/index.js';
import {
  matchingRoutes,
  type MatchService,
  type PersistedMatchesService,
  type ProgramListingPort,
} from '../modules/matching/index.js';
import { readBody, readQuery } from './body.js';
import type { AppContext, AppEnv, RouteSpec } from './context.js';
import { apiErrorOf, problemResponse } from './problem.js';
import { RouteTable } from './route-table.js';

/**
 * HTTP surface of apps/core (Hono). Every API route is registered through the RouteTable (audience-derived auth,
 * 15s Profile Gate and idempotency). Errors are RFC 9457 problem+json with a trace id; nothing logged carries
 * request bodies, tokens or applicant data.
 *   GET  /healthz
 *   GET  /api/v1/wiki/programs (public, read-only)       POST /api/v1/dev/match (local profile only)
 *   /api/v1/auth/*, /api/v1/profile*, /api/v1/account*   (identity)
 *   /api/v1/intake/*, /api/v1/webhooks/elevenlabs/*      (intake)
 *   /api/v1/matches*                                     (matching)
 *   /api/v1/cart/*, /orders*, /credits, /applications/*, /pay/*, /webhooks/stripe   (commerce, ENG-T4)
 */
const MatchRequest = z.strictObject({
  input: ApplicantMatchInput,
  /** Fixed evaluation clock for tests / demos (ruling: Gate 7 profiles pin `asOf`). */
  asOf: z.iso.datetime({ offset: true }).optional(),
});

const ProgramsQuery = z.strictObject({ season: AdmissionSeason, country: Iso2.optional() });

export interface AppDeps {
  readonly programs: ProgramListingPort;
  readonly matching: MatchService;
  /** LOW-5: dev/test routes exist only when explicitly enabled (INFRA_PROFILE=local). */
  readonly devEndpoints: boolean;
  readonly clientIpHeader: string | undefined;
  readonly auth: AuthService;
  readonly profile: ProfileService;
  readonly intake: IntakeService;
  readonly webhooks: VoiceWebhooks;
  readonly matches: PersistedMatchesService;
  readonly tokens: AccessTokenPort;
  readonly identityStore: IdentityStore;
  readonly idempotencyStore: IdempotencyStore;
  readonly commerce: {
    readonly checkout: CheckoutService;
    readonly pay: PayService;
    readonly post: PostPaymentService;
    readonly webhooks: StripeWebhooks;
  };
  readonly edge: EdgeContextPort;
  /** Stage 6 guided self-submission (`/applications`, ENG-T5 5.4). */
  readonly stage6: Stage6Service;
  readonly corrections: CorrectionService;
  /** The vault routes (documents, essay review); built by the vault wiring (503 when the pipeline is not composed). */
  readonly vaultRoutes: readonly RouteSpec[];
  readonly msgRoutes: readonly RouteSpec[];
  readonly counselorRoutes: readonly RouteSpec[];
  readonly feedbackRoutes: readonly RouteSpec[];
  readonly telemetry: { routes(): readonly RouteSpec[]; onSignedIn: SignedInHook };
  /** Local-profile-only routes contributed by the dev composition (e.g. driving stripe-fake); ignored otherwise. */
  readonly devRoutes?: readonly RouteSpec[];
}

export interface BuiltApp {
  readonly app: Hono<AppEnv>;
  readonly routes: RouteTable;
  readonly fetch: Hono<AppEnv>['fetch'];
}

function clientIp(c: AppContext, header: string | undefined): string | undefined {
  if (header !== undefined) {
    const v = c.req.header(header)?.split(',')[0]?.trim();
    return v === undefined || v === '' ? undefined : v.slice(0, 64);
  }
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined; // in-process requests (tests) have no socket
  }
}

export function buildApp(deps: AppDeps): BuiltApp {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    const traceId = randomUUID();
    c.set('traceId', traceId);
    c.set('clientIp', clientIp(c, deps.clientIpHeader));
    c.set('auth', undefined);
    await next();
    c.header('x-trace-id', traceId);
  });
  app.onError((error, c) => {
    const typed = apiErrorOf(error);
    if (typed !== undefined) return problemResponse(c, typed);
    if (error instanceof HTTPException && error.status === 413) {
      return problemResponse(c, new ApiError('PAYLOAD_TOO_LARGE'));
    }
    console.error(JSON.stringify({ event: 'UNHANDLED_ERROR', error: error.name, traceId: c.get('traceId') }));
    return problemResponse(c, new ApiError('INTERNAL'));
  });
  app.notFound((c) => problemResponse(c, new ApiError('NOT_FOUND')));

  app.get('/healthz', (c) => c.json({ status: 'ok' }));

  const routes = new RouteTable(app, {
    authenticate: authenticate(deps.tokens, deps.identityStore),
    requireCompletedProfile,
    idempotency: idempotency(deps.idempotencyStore),
    isProfileGateExempt,
  });
  for (const spec of [
    ...identityRoutes(deps.auth, deps.profile, deps.telemetry.onSignedIn),
    ...intakeRoutes(deps.intake, deps.webhooks),
    ...matchingRoutes(deps.matches),
    ...applicationRoutes(deps.stage6, deps.corrections),
    ...deps.vaultRoutes,
    ...deps.msgRoutes,
    ...deps.counselorRoutes,
    ...deps.feedbackRoutes,
    ...deps.telemetry.routes(),
    ...commerceRoutes({
      checkout: deps.commerce.checkout,
      pay: deps.commerce.pay,
      post: deps.commerce.post,
      webhooks: deps.commerce.webhooks,
      edge: deps.edge,
    }),
  ]) {
    routes.add(spec);
  }

  routes.add({
    method: 'GET',
    path: '/api/v1/wiki/programs',
    audience: 'public',
    handler: async (c) => {
      const q = readQuery(c, ProgramsQuery);
      return c.json({ programs: await deps.programs.listMatchable(q.season, q.country) });
    },
  });

  if (deps.devEndpoints) {
    for (const spec of deps.devRoutes ?? []) routes.add(spec);
    routes.add({
      method: 'POST',
      path: '/api/v1/dev/match',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, MatchRequest);
        const result = await deps.matching.match(
          body.input,
          body.asOf === undefined ? {} : { asOf: new Date(body.asOf) },
        );
        return c.json(result);
      },
    });
  }

  return { app, routes, fetch: app.fetch };
}
