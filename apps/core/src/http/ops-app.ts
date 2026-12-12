import { Hono } from 'hono';
import type { RateLimitPort, WebAuthnVerifierPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import {
  AdminActionRunner,
  AdminAuthService,
  BreakerClearService,
  FlagService,
  RolePermissionService,
  StepUpPreflight,
  TakeoverService,
  WikiRequestService,
  adminHandlers,
  registerAdminRoutes,
  type AdminSessionTokens,
  type AdminStore,
  type BreakerClearPort,
  type CrawlerAdminReadPort,
  type EconomicsReadPort,
  type CrawlerPolicyEnv,
  type CuratorInboxPort,
  type FeatureFlagPort,
  type RefundApprovalPort,
  type RegisteredAdminRoute,
  type RolePermissionPort,
  type SecurityEventSink,
  type ThreadTakeoverPort,
} from '../modules/admin/index.js';
import type { IncidentSinkPort } from '../modules/ops/index.js';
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
  readonly rolePermissions: RolePermissionPort;
  /** Where a founder's permission change is paged (P1 `ROLE_PERMISSION_CHANGED`). */
  readonly incidents: IncidentSinkPort;
  readonly flags: FeatureFlagPort;
  readonly breakers: BreakerClearPort;
  readonly curatorInbox: CuratorInboxPort;
  readonly crawler: CrawlerAdminReadPort;
  readonly economics: EconomicsReadPort;
  /** `publicBaseDomain` and the local fixture hosts: the COMM-ARCH-T6-OPTION-B host policy reads both. */
  readonly crawlerPolicy: CrawlerPolicyEnv;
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
  const rolePermissions = new RolePermissionService(deps.rolePermissions, deps.incidents);
  const wiki = new WikiRequestService(deps.curatorInbox, deps.crawler, deps.crawlerPolicy);
  const auth = new AdminAuthService({
    store: deps.store,
    preflight: new StepUpPreflight(rolePermissions, wiki),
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
    handlers: adminHandlers({
      auth,
      takeover: new TakeoverService(deps.threads),
      refunds: deps.refunds,
      rolePermissions,
      flags: new FlagService(deps.flags),
      breakers: new BreakerClearService(deps.breakers),
      wiki,
      crawler: deps.crawler,
      economics: deps.economics,
    }),
  });
  return { app, routes, fetch: app.fetch };
}
