import { Hono } from 'hono';
import { z } from 'zod';
import { AdmissionSeason, ApplicantMatchInput, Iso2 } from '@prometheus/contracts';
import type { EdgeContextPort } from '@prometheus/infra-ports';
import {
  commerceRoutes,
  type CheckoutService,
  type PayService,
  type PublicQuoteService,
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
import { publicWikiRoutes, type PublicWikiService } from '../modules/wikipub/index.js';
import { readBody, readQuery } from './body.js';
import { installCommonHttp } from './common.js';
import type { AppEnv, RouteSpec } from './context.js';
import type { PublicReadThrottle } from './public-read-throttle.js';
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
  readonly publicWiki: PublicWikiService;
  /** R1: the per-address budget of the anonymous read routes (`/wiki/*`, `/public/price-quote`). */
  readonly publicReadThrottle: PublicReadThrottle;
  readonly matching: MatchService;
  /** LOW-5: dev/test routes exist only when explicitly enabled (INFRA_PROFILE=local). */
  readonly devEndpoints: boolean;
  readonly clientIpHeader: string | undefined;
  /** Exact origins allowed to refresh / log out with the session cookie (ADR-S-T7-07). */
  readonly sessionOrigins: readonly string[];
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
    readonly publicQuote: PublicQuoteService;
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

export function buildApp(deps: AppDeps): BuiltApp {
  const app = new Hono<AppEnv>();
  installCommonHttp(app, deps.clientIpHeader);

  app.get('/healthz', (c) => c.json({ status: 'ok' }));

  const routes = new RouteTable(app, {
    authenticate: authenticate(deps.tokens, deps.identityStore),
    requireCompletedProfile,
    idempotency: idempotency(deps.idempotencyStore),
    isProfileGateExempt,
  });
  for (const spec of [
    ...identityRoutes(deps.auth, deps.profile, deps.sessionOrigins, deps.telemetry.onSignedIn),
    ...intakeRoutes(deps.intake, deps.webhooks),
    ...matchingRoutes(deps.matches),
    ...applicationRoutes(deps.stage6, deps.corrections),
    ...deps.vaultRoutes,
    ...deps.msgRoutes,
    ...deps.counselorRoutes,
    ...deps.feedbackRoutes,
    ...deps.telemetry.routes(),
    ...publicWikiRoutes(deps.publicWiki, deps.publicReadThrottle),
    ...commerceRoutes({
      checkout: deps.commerce.checkout,
      publicQuote: deps.commerce.publicQuote,
      pay: deps.commerce.pay,
      post: deps.commerce.post,
      webhooks: deps.commerce.webhooks,
      edge: deps.edge,
      throttle: deps.publicReadThrottle,
    }),
  ]) {
    routes.add(spec);
  }

  routes.add({
    method: 'GET',
    path: '/api/v1/wiki/programs',
    audience: 'public',
    handler: async (c) => {
      await deps.publicReadThrottle.enforce(c, 'wiki');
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
