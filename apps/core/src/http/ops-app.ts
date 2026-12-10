import { Hono } from 'hono';
import type { RateLimitPort, WebAuthnVerifierPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import {
  AdminActionRunner,
  AdminAuthService,
  TakeoverService,
  adminHandlers,
  registerAdminRoutes,
  type AdminSessionTokens,
  type AdminStore,
  type RefundApprovalPort,
  type RegisteredAdminRoute,
  type SecurityEventSink,
  type ThreadTakeoverPort,
} from '../modules/admin/index.js';
import { installCommonHttp } from './common.js';
import type { AppEnv } from './context.js';

export interface OpsAppDeps {
  readonly store: AdminStore;
  readonly verifier: WebAuthnVerifierPort;
  readonly tokens: AdminSessionTokens;
  readonly rateLimit: RateLimitPort;
  readonly ids: IdGen;
  readonly threads: ThreadTakeoverPort;
  readonly refunds: RefundApprovalPort;
  readonly events: SecurityEventSink;
  readonly rpId: string;
  readonly origin: string;
  readonly ipHmac: (ip: string | undefined) => string;
  readonly clientIpHeader: string | undefined;
}

export interface BuiltOpsApp {
  readonly app: Hono<AppEnv>;
  readonly routes: readonly RegisteredAdminRoute[];
  readonly fetch: Hono<AppEnv>['fetch'];
}

/**
 * HTTP surface of the ops-api process (TC-19 F-04): `/healthz` and the admin routes of the permission table ONLY, every route registered from the canonical permission table
 * (`ADMIN_ROUTES`). The public core never mounts any of it (a fitness test proves the route tables are disjoint).
 */
export function buildOpsApp(deps: OpsAppDeps): BuiltOpsApp {
  const app = new Hono<AppEnv>();
  installCommonHttp(app, deps.clientIpHeader);
  app.get('/healthz', (c) => c.json({ status: 'ok', service: 'ops-api' }));
  const auth = new AdminAuthService({
    store: deps.store,
    verifier: deps.verifier,
    tokens: deps.tokens,
    rateLimit: deps.rateLimit,
    events: deps.events,
    ids: deps.ids,
    rpId: deps.rpId,
    origin: deps.origin,
    ipHmac: deps.ipHmac,
  });
  const actions = new AdminActionRunner({
    store: deps.store,
    verifier: deps.verifier,
    rateLimit: deps.rateLimit,
    events: deps.events,
    ids: deps.ids,
    rpId: deps.rpId,
    origin: deps.origin,
    ipHmac: deps.ipHmac,
  });
  const routes = registerAdminRoutes({
    app,
    authenticate: (authorization) => auth.authenticate(authorization),
    runner: actions,
    events: deps.events,
    handlers: adminHandlers({ auth, takeover: new TakeoverService(deps.threads), refunds: deps.refunds }),
  });
  return { app, routes, fetch: app.fetch };
}
