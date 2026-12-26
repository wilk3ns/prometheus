import { Hono } from 'hono';
import type { RateLimitPort, ServerEventPort, WebAuthnVerifierPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import {
  AdminActionRunner,
  AdminAuthService,
  Applicant360Service,
  ApplicantDirectoryService,
  type DirectorySearchKeys,
  ApplicantMessageService,
  ApplicationOpsService,
  BreakGlassService,
  BreakerClearService,
  ChannelSpendService,
  ExperimentService,
  PricingAdminService,
  CampaignAdminService,
  type CampaignAdminPort,
  DocumentBreakGlassService,
  DocumentOverrideService,
  ProfileCorrectionService,
  FeedbackLoopService,
  FlagService,
  InboxService,
  LookingGlassService,
  ObservatoryService,
  ManualRefundService,
  OrderOpsService,
  PromoMintService,
  RolePermissionService,
  SettlementResolveService,
  SiblingHoldService,
  StepUpPreflight,
  TakeoverService,
  WikiRequestService,
  adminHandlers,
  registerAdminRoutes,
  type AdminSessionTokens,
  type AdminStore,
  type BreakGlassPort,
  type ResolutionPorts,
  type BreakerClearPort,
  type ChannelSpendPort,
  type ExperimentAdminPort,
  type PricingAdminPort,
  type CrawlerAdminReadPort,
  type ApplicantOrdersReadPort,
  type DirectoryReadPort,
  type EconomicsReadPort,
  type CrawlerPolicyEnv,
  type CuratorInboxPort,
  type FeatureFlagPort,
  type IntelligencePorts,
  type MoneyOpsPorts,
  type PortalHealthReadPort,
  type RefundApprovalPort,
  type RegisteredAdminRoute,
  type RolePermissionPort,
  type SecurityEventSink,
  type TicketReadPort,
  type TicketWorkPort,
  type ThreadTakeoverPort,
  type WikiStudioReadPort,
} from '../modules/admin/index.js';
import type { IncidentSinkPort } from '../modules/ops/index.js';
import { installCommonHttp } from './common.js';
import type { ClientAddressGate } from './client-address.js';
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
  /** The student / promo / settlement directories (ENG-T7 M-0.2b). */
  readonly directory: DirectoryReadPort;
  /** One student's orders for support (ENG-T8 H-11). */
  readonly applicantOrders: ApplicantOrdersReadPort;
  readonly economics: EconomicsReadPort;
  /** M1: the inbox's read and work sides over `ops.discrepancy_ticket`. */
  readonly tickets: TicketReadPort & TicketWorkPort;
  /** M4/M5: the Wiki Studio lists and the portal health board. */
  readonly studio: WikiStudioReadPort & PortalHealthReadPort;
  /** M2/M6: the economics mutations, implemented by the commerce module. */
  readonly money: MoneyOpsPorts;
  /** M3: the student 360 view, the document override, the profile correction, staff messages and the application actions, implemented by the owning modules. */
  readonly resolution: ResolutionPorts;
  /** M8 zone 5 / M6: the safe-slot experiments (owned by `tel`) and the channel spend (owned by `econ`). */
  readonly growth: { readonly experiments: ExperimentAdminPort; readonly channelSpend: ChannelSpendPort };
  /** M6: the price lists (ADR-S-T7-23), implemented by the commerce module that owns `commerce.price_set`. */
  readonly pricing: PricingAdminPort;
  readonly campaigns: CampaignAdminPort;
  /** M3: the break-glass grants (`ops.break_glass_grant`, owned by the admin plane). */
  readonly grants: BreakGlassPort;
  /** M7 / M8: the Looking Glass and the Observatory readers (K5 and FULL) and the loop actions on a feedback event. */
  readonly intelligence: IntelligencePorts;
  /** The funnel's server-authoritative steps an operator's action makes true (`portal_submitted` on a recorded submission), told after the commit. */
  readonly serverEvents: ServerEventPort;
  /** `publicBaseDomain` and the local fixture hosts: the COMM-ARCH-T6-OPTION-B host policy reads both. */
  readonly crawlerPolicy: CrawlerPolicyEnv;
  readonly events: SecurityEventSink;
  readonly rpId: string;
  readonly origin: string;
  readonly ipHmac: (ip: string | undefined) => string;
  /** The keys of the applicant directory search (exact e-mail by HMAC, keyed query digest in the audit row). */
  readonly directorySearch: DirectorySearchKeys;
  readonly clientAddress: ClientAddressGate;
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
  installCommonHttp(app, deps.clientAddress);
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
    clientAddress: deps.clientAddress,
    authenticate: (sessionToken) => auth.authenticate(sessionToken),
    origin: deps.origin,
    runner: actions,
    events: deps.events,
    grants: deps.grants,
    art9: { isArt9: async (tx, documentId) => (await deps.resolution.documents.facts(tx, documentId))?.art9 },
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
      directory: deps.directory,
      applicantOrders: deps.applicantOrders,
      applicantDirectory: new ApplicantDirectoryService(deps.directory, deps.directorySearch),
      experiments: new ExperimentService(deps.growth.experiments),
      channelSpend: new ChannelSpendService(deps.growth.channelSpend, () => new Date()),
      pricing: new PricingAdminService(deps.pricing),
      campaigns: new CampaignAdminService(deps.campaigns),
      inbox: new InboxService(deps.tickets, deps.tickets),
      studio: deps.studio,
      portals: deps.studio,
      manualRefunds: new ManualRefundService(deps.money.manualRefunds),
      siblingHolds: new SiblingHoldService(deps.money.siblingHolds),
      promos: new PromoMintService(deps.money.promos),
      orderOps: new OrderOpsService(deps.money.orders, deps.money.mail),
      settlements: new SettlementResolveService(deps.money.settlements),
      applicant360: new Applicant360Service(deps.resolution.view, () => new Date()),
      breakGlass: new BreakGlassService(deps.grants, deps.ids),
      documentView: new DocumentBreakGlassService(
        deps.resolution.documents,
        deps.resolution.documentLinks,
        () => new Date(),
      ),
      documentOverride: new DocumentOverrideService(deps.resolution.documents),
      profileCorrection: new ProfileCorrectionService(
        deps.resolution.profiles,
        deps.resolution.minorOrders,
        deps.resolution.minorChecklists,
      ),
      applicantMessages: new ApplicantMessageService(deps.resolution.messages),
      applicationOps: new ApplicationOpsService(
        deps.resolution.applications,
        deps.resolution.disputes,
        deps.serverEvents,
      ),
      lookingGlass: new LookingGlassService(
        deps.intelligence.lookingGlassK5,
        deps.intelligence.lookingGlassFull,
      ),
      observatory: new ObservatoryService(deps.intelligence.observatoryK5, deps.intelligence.observatoryFull),
      feedbackLoop: new FeedbackLoopService(
        deps.intelligence.feedbackEvents,
        deps.intelligence.moderation,
        deps.incidents,
        deps.intelligence.openTickets,
      ),
    }),
  });
  return { app, routes, fetch: app.fetch };
}
