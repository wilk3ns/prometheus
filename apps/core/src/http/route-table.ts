import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { ApiError } from '@prometheus/contracts';
import type {
  AppEnv,
  AppMiddleware,
  Audience,
  HttpMethod,
  ReplayHydrate,
  ReplayView,
  RouteSpec,
} from './context.js';
import type { ClientAddressGate } from './client-address.js';

/**
 * The ONLY way apps/core registers API routes (ENG-T3 §3.3 fitness rule). The middleware chain is derived from
 * the declared audience, so a route can never opt out of authentication or the 15s Profile Gate by accident:
 *   client address -> body limit -> [app] authenticate -> [app, unless exempt] requireCompletedProfile -> [idempotent] -> handler
 * `pay` routes additionally get `Cache-Control: no-store` + `Referrer-Policy: no-referrer` on every response.
 * The table keeps every registration so the route-table fitness test can enumerate them.
 */
export interface RouteGuards {
  /** The refusal of a request without a client address (production profiles); mounted by `add` for every route, so none can opt out. */
  readonly clientAddress: ClientAddressGate;
  readonly authenticate: AppMiddleware;
  readonly requireCompletedProfile: AppMiddleware;
  /** Builds the idempotency middleware of one route from its (non-sensitive) replay view and the body members its request hash leaves out. */
  readonly idempotency: (
    replayView: ReplayView | undefined,
    hydrate?: ReplayHydrate,
    credentialFields?: readonly string[],
  ) => AppMiddleware;
  /** `profile-gate-exemptions.ts` (identity module). */
  readonly isProfileGateExempt: (method: HttpMethod, path: string) => boolean;
}

export interface RegisteredRoute {
  readonly method: HttpMethod;
  readonly path: string;
  readonly audience: Audience;
  readonly profileGated: boolean;
  readonly idempotent: boolean;
}

export const DEFAULT_BODY_LIMIT = 64 * 1024;

/** ENG-T4 §4.2: capability-token responses are never cached and never leak a referrer (errors included). */
const payHeaders: AppMiddleware = async (c, next) => {
  try {
    await next();
  } finally {
    c.header('cache-control', 'no-store');
    c.header('referrer-policy', 'no-referrer');
  }
};

export class RouteTable {
  private readonly routes: RegisteredRoute[] = [];

  constructor(
    private readonly app: Hono<AppEnv>,
    private readonly guards: RouteGuards,
  ) {}

  add(spec: RouteSpec): void {
    const gated = spec.audience === 'app' && !this.guards.isProfileGateExempt(spec.method, spec.path);
    const routeKey = `${spec.method} ${spec.path}`;
    const chain: AppMiddleware[] = [
      async (c, next) => {
        c.set('routeKey', routeKey);
        await next();
      },
      this.guards.clientAddress.guard(spec.audience),
      bodyLimit({
        maxSize: spec.bodyLimitBytes ?? DEFAULT_BODY_LIMIT,
        // rendered as problem+json (with the trace id) by the app error handler
        onError: () => {
          throw new ApiError('PAYLOAD_TOO_LARGE');
        },
      }),
    ];
    if (spec.audience === 'pay') chain.unshift(payHeaders);
    if (spec.audience === 'app') chain.push(this.guards.authenticate);
    if (gated) chain.push(this.guards.requireCompletedProfile);
    if (spec.idempotent === true) {
      if (spec.audience !== 'app')
        throw new Error(`${routeKey}: idempotency needs an authenticated principal`);
      chain.push(
        this.guards.idempotency(spec.replayView, spec.replayHydrate, spec.idempotencyCredentialFields),
      );
    }
    const handler: AppMiddleware = (c) => spec.handler(c);
    this.app.on([spec.method], [spec.path], ...chain, handler);
    this.routes.push({
      method: spec.method,
      path: spec.path,
      audience: spec.audience,
      profileGated: gated,
      idempotent: spec.idempotent === true,
    });
  }

  list(): readonly RegisteredRoute[] {
    return this.routes;
  }
}
