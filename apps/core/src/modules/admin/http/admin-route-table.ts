import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { z } from 'zod';
import { ApiError, STEP_UP_ACTIONS, StepUpEnvelope } from '@prometheus/contracts';
import { readBody } from '../../../http/body.js';
import { requireExactOrigin, SAFE_METHODS } from '../../../http/origin.js';
import type { ClientAddressGate } from '../../../http/client-address.js';
import type { AppContext, AppEnv, AppMiddleware } from '../../../http/context.js';
import { problemResponse, validationError } from '../../../http/problem.js';
import { readOpsSessionCookie } from './session-cookie.js';
import { assertTargetsBound, type ActionOutcome, type AdminActionRunner } from '../app/action-runner.js';
import type { AdminPrincipal, AdminReadTx, AdminTx, StepUpProof } from '../app/ports.js';
import { ART9_ROLES, type BreakGlassPort, type LiveGrant } from '../app/resolution-ports.js';
import type { AuditDraft } from '../domain/audit.js';
import type { SecurityEventSink } from '../domain/security-event.js';
import {
  ADMIN_ROUTES,
  GRANT_PARAM,
  mayCall,
  resolveAction,
  routeKeyOf,
  tableViolations,
  type AdminRouteDef,
  type AdminRouteId,
  type Disclosure,
} from '../domain/permissions.js';

/** The ops-api's request body limit: 64 KB (an assertion is ~1 KB, a payload a few hundred bytes). */
export const ADMIN_BODY_LIMIT_BYTES = 64 * 1024;

export type SuccessStatus = 200 | 201 | 202;

export interface ActionCtx {
  readonly principal: AdminPrincipal;
  readonly pathParams: Readonly<Record<string, string>>;
  readonly ip: string | undefined;
  /** Present exactly on a step-up row: what authorised the action. */
  readonly stepUp: StepUpProof | undefined;
  /** What the handler's `gather` returned (it ran BEFORE the transaction); `undefined` for a handler without one. */
  readonly gathered: unknown;
}

export interface GatherCtx {
  readonly principal: AdminPrincipal;
  readonly pathParams: Readonly<Record<string, string>>;
}

export interface ReadCtx {
  readonly principal: AdminPrincipal;
  readonly pathParams: Readonly<Record<string, string>>;
  /** The URL query (a handler validates it against its own strict schema). Never a personal selector: that is `body`. */
  readonly query: Readonly<Record<string, string>>;
  /** The parsed body of a row with `readBody` (validated by the handler's `input` schema); `undefined` on every other read. */
  readonly body: unknown;
  readonly disclosure: Disclosure;
  /** The caller's live break-glass grant on the path's target, present only on a row that declares a `grant` (and, for `REQUIRED`, always: the registration refused otherwise). */
  readonly grant: LiveGrant | undefined;
}

/**
 * What a row's handler IS, by the row's `kind` (registration refuses a mismatch). A handler never checks a role, never opens a transaction, never
 * calls the step-up runner: the registration does all three around it (architect M-C1 C1 A-4), so a forgotten call cannot leave a mutation
 * un-stepped-up or unaudited.
 */
export type AdminRouteHandler =
  | {
      readonly kind: 'CEREMONY';
      handle(c: AppContext, admin: AdminPrincipal | undefined): Promise<Response> | Response;
    }
  | {
      readonly kind: 'READ';
      /** The body schema of a `readBody` row (a POST read); a GET read has none. */
      readonly input?: z.ZodType;
      query(
        tx: AdminReadTx,
        ctx: ReadCtx,
      ): Promise<{ readonly result: unknown; readonly audit?: AuditDraft }>;
    }
  | {
      readonly kind: 'MUTATION';
      /** The body schema of a mutation WITHOUT a step-up; a step-up row is validated by its action's schema in `STEP_UP_ACTIONS` instead. */
      readonly input?: z.ZodType;
      /** The HTTP status of the accepted answer: 202 for a request the curator will act on, 201 for a created request, 200 otherwise; a function picks it from the result (a replay is not a creation). */
      readonly successStatus?: SuccessStatus | ((result: unknown) => SuccessStatus);
      /**
       * Work that must NOT run inside the admin transaction (a vendor round trip would hold the connection and the consumed challenge idle under the transaction's timeouts). It runs after the
       * role gate, the strict payload schema, the target binding and the mutation throttle (`runner.admit`), and before the runner opens its transaction; its answer reaches `work` as `ctx.gathered`. Whatever it read is a HINT:
       * `work` re-reads the facts it depends on under its own locks and refuses a mismatch.
       */
      gather?(input: unknown, ctx: GatherCtx): Promise<unknown>;
      work(tx: AdminTx, input: unknown, ctx: ActionCtx): Promise<ActionOutcome<unknown>>;
    };

type DenyAllId = Extract<(typeof ADMIN_ROUTES)[number], { access: 'DENY_ALL' }>['id'];

export interface AdminRouteTableDeps {
  readonly app: Hono<AppEnv>;
  /** Every admin route (the login included) is refused without a client address on a production profile: an ops action is audited with its address reference. */
  readonly clientAddress: ClientAddressGate;
  /** The principal behind the `__Host-ops_session` cookie's token (ADR-S-T7-08: no other transport). */
  readonly authenticate: (sessionToken: string | undefined) => Promise<AdminPrincipal | undefined>;
  /** The one origin a state-changing request may come from (exact match; the ops SPA). */
  readonly origin: string;
  readonly runner: AdminActionRunner;
  /** A refusal of a DENY_ALL row (the raw export) is a zero-PII security event. */
  readonly events: SecurityEventSink;
  /** The break-glass grants a `grant` row consults, in the request's own transaction. */
  readonly grants: BreakGlassPort;
  /** The `ART9_MEDICAL_SUPER_OPS` predicate: is this document GDPR Art. 9 health data? `undefined` when there is no such document. */
  readonly art9: Art9Classifier;
  /** One handler per table id except the DENY_ALL rows (the registration answers those itself): a missing or an extra one fails the boot. */
  readonly handlers: Readonly<Record<Exclude<AdminRouteId, DenyAllId>, AdminRouteHandler>>;
  readonly table?: readonly AdminRouteDef[];
}

export interface Art9Classifier {
  isArt9(tx: AdminReadTx['scope'], documentId: string): Promise<boolean | undefined>;
}

export interface RegisteredAdminRoute {
  readonly key: string;
  readonly def: AdminRouteDef;
}

const KIND_OF_HANDLER: Readonly<Record<RouteKindOfDef, AdminRouteHandler['kind']>> = {
  CEREMONY: 'CEREMONY',
  READ: 'READ',
  MUTATION: 'MUTATION',
};
type RouteKindOfDef = AdminRouteDef['kind'];

function handlerProblems(
  table: readonly AdminRouteDef[],
  handlers: Readonly<Record<string, AdminRouteHandler>>,
): string[] {
  const problems: string[] = [];
  for (const def of table) {
    const handler = handlers[def.id];
    if (def.access === 'DENY_ALL') {
      if (handler !== undefined) problems.push(`${def.id}: a DENY_ALL route has no handler`);
      continue;
    }
    if (handler === undefined) {
      problems.push(`${def.id}: no handler`);
      continue;
    }
    if (handler.kind !== KIND_OF_HANDLER[def.kind])
      problems.push(`${def.id}: handler kind ${handler.kind} is not ${def.kind}`);
    if (handler.kind === 'MUTATION' && (handler.input === undefined) !== (def.stepUp !== undefined))
      problems.push(
        `${def.id}: a step-up mutation takes its schema from STEP_UP_ACTIONS, any other mutation declares its own input`,
      );
  }
  for (const id of Object.keys(handlers))
    if (!table.some((def) => def.id === id)) problems.push(`${id}: handler without a route`);
  return problems;
}

export function registerAdminRoutes(deps: AdminRouteTableDeps): readonly RegisteredAdminRoute[] {
  const table = deps.table ?? ADMIN_ROUTES;
  const problems = [...tableViolations(table), ...handlerProblems(table, deps.handlers)];
  if (problems.length > 0) throw new Error(`admin route table is invalid: ${problems.join('; ')}`);

  const registered: RegisteredAdminRoute[] = [];
  for (const def of table) {
    const handler = (deps.handlers as Readonly<Record<string, AdminRouteHandler | undefined>>)[def.id];
    const chain: AppMiddleware[] = [
      async (c, next) => {
        c.set('routeKey', routeKeyOf(def));
        await next();
      },
      deps.clientAddress.guard('admin'),
      // ADR-S-T7-08: every non-GET carries the exact ops origin, checked before any session is read or body parsed
      async (c, next) => {
        if (!SAFE_METHODS.has(c.req.method)) requireExactOrigin(c, [deps.origin]);
        await next();
      },
      bodyLimit({
        maxSize: ADMIN_BODY_LIMIT_BYTES,
        onError: () => {
          throw new ApiError('PAYLOAD_TOO_LARGE');
        },
      }),
      // never cached, never referred: a session response or an options challenge is one-shot data
      async (c, next) => {
        await next();
        c.header('cache-control', 'no-store');
      },
    ];
    if (def.access !== 'PUBLIC')
      chain.push(async (c, next) => {
        const admin = await deps.authenticate(readOpsSessionCookie(c));
        if (admin === undefined) return problemResponse(c, new ApiError('UNAUTHENTICATED'));
        // the role gate is the LIVE capability of the caller's role (the principal was loaded with this request), checked BEFORE any body is read;
        // a DENY_ALL row refuses every role with its own code
        if (def.access === 'DENY_ALL' && def.denyCode !== undefined) {
          deps.events.record({ kind: 'RAW_EXPORT_REFUSED' });
          return problemResponse(c, new ApiError(def.denyCode));
        }
        if (!mayCall(def, admin, c.req.param())) return problemResponse(c, new ApiError('FORBIDDEN'));
        c.set('admin', admin);
        await next();
        return undefined;
      });
    deps.app.on([def.method], [def.path], ...chain, (c) => respond(deps, def, handler, c));
    registered.push({ key: routeKeyOf(def), def });
  }
  return registered;
}

const statusOf = (
  status: SuccessStatus | ((result: unknown) => SuccessStatus) | undefined,
  result: unknown,
): SuccessStatus => (typeof status === 'function' ? status(result) : (status ?? 200));

const principalOf = (c: AppContext): AdminPrincipal => {
  const admin = c.get('admin');
  if (admin === undefined) throw new ApiError('UNAUTHENTICATED');
  return admin;
};

/**
 * The row policy of `def` on the path's document, inside the transaction `scope` belongs to. A health (Art. 9) document is the business of SUPER_ADMIN and OPS_MANAGER only
 * (lock L3): any other role is a 403 and a zero-PII security event (its metric is the A-9 counter), never a leak of whether the document exists.
 */
async function enforceRowPolicy(
  deps: AdminRouteTableDeps,
  def: AdminRouteDef,
  scope: AdminReadTx['scope'],
  principal: AdminPrincipal,
  pathParams: Readonly<Record<string, string>>,
): Promise<void> {
  if (def.rowPolicy === undefined) return;
  const art9 = await deps.art9.isArt9(scope, pathParams['docId'] ?? '');
  if (art9 === undefined) throw new ApiError('NOT_FOUND');
  if (art9 && !ART9_ROLES.includes(principal.role)) {
    deps.events.record({ kind: 'BREAK_GLASS_ART9_DENIED' });
    throw new ApiError('FORBIDDEN', 'ART9_MEDICAL_LOCK');
  }
}

/** The caller's live grant on the path's target; a `REQUIRED` grant that does not exist is the 403 BREAK_GLASS_REQUIRED (before any read of the target). */
async function liveGrantOf(
  deps: AdminRouteTableDeps,
  def: AdminRouteDef,
  scope: AdminReadTx['scope'],
  principal: AdminPrincipal,
  pathParams: Readonly<Record<string, string>>,
): Promise<LiveGrant | undefined> {
  if (def.grant === undefined) return undefined;
  const id = pathParams[GRANT_PARAM[def.grant.kind]] ?? '';
  const grant = await deps.grants.live(
    scope,
    principal.adminId,
    def.grant.kind === 'APPLICANT_PII'
      ? { kind: 'APPLICANT_PII', applicantId: id }
      : { kind: 'DOCUMENT', documentId: id },
  );
  if (grant === undefined && def.grant.mode === 'REQUIRED') throw new ApiError('BREAK_GLASS_REQUIRED');
  return grant;
}

async function respond(
  deps: AdminRouteTableDeps,
  def: AdminRouteDef,
  handler: AdminRouteHandler | undefined,
  c: AppContext,
): Promise<Response> {
  if (handler === undefined) throw new ApiError('INTERNAL');
  const runner = deps.runner;
  const ip = c.get('clientIp');
  const pathParams = c.req.param();
  switch (handler.kind) {
    case 'CEREMONY':
      return handler.handle(c, c.get('admin'));
    case 'READ': {
      const principal = principalOf(c);
      const disclosure = def.disclosure?.[principal.role] ?? 'FULL';
      const body = def.readBody === true ? await readBody(c, handler.input as z.ZodType) : undefined;
      return c.json(
        await runner.read(principal, def, { ip, disclosure }, async (tx) => {
          const grant = await liveGrantOf(deps, def, tx.scope, principal, pathParams);
          await enforceRowPolicy(deps, def, tx.scope, principal, pathParams);
          return handler.query(tx, { principal, pathParams, query: c.req.query(), body, disclosure, grant });
        }),
      );
    }
    case 'MUTATION': {
      const principal = principalOf(c);
      if (def.stepUp === undefined) {
        const input = await readBody(c, handler.input as z.ZodType);
        const admission = await runner.admit(principal);
        const result = await runner.run(
          admission,
          principal,
          def,
          { ip, pathParams },
          undefined,
          async (tx) => {
            await enforceRowPolicy(deps, def, tx.scope, principal, pathParams);
            return handler.work(tx, input, {
              principal,
              pathParams,
              ip,
              stepUp: undefined,
              gathered: undefined,
            });
          },
        );
        return c.json(result, statusOf(handler.successStatus, result));
      }
      const envelope = await readBody(c, StepUpEnvelope);
      // the catalogue's strict schema: what the admin signed is exactly what the action accepts
      // the action is the one the path selects (`byParam`): a flag with an action of its own is signed under THAT action's schema
      const parsed = STEP_UP_ACTIONS[resolveAction(def.stepUp, pathParams)].payload.safeParse(
        envelope.payload,
      );
      if (!parsed.success) throw validationError(parsed.error, 'the payload is not valid for this action');
      assertTargetsBound(def.stepUp, parsed.data, pathParams);
      // counted BEFORE the pre-transaction vendor read: an admin past the budget costs the vendor nothing (architect PR review C2 finding 1)
      const admission = await runner.admit(principal);
      // a route that reads a vendor first (the settlement `gather`) verifies the assertion BEFORE that read: a forged or spent proof costs the vendor nothing (nothing is consumed here, the action's own
      // transaction consumes it); a route without a pre-transaction read has nothing to protect and verifies once, in its transaction
      if (handler.gather !== undefined)
        await runner.precheckStepUp(
          principal,
          def,
          { pathParams },
          { payload: parsed.data, assertion: envelope.assertion },
        );
      const gathered = await handler.gather?.(parsed.data, { principal, pathParams });
      const result = await runner.run(
        admission,
        principal,
        def,
        { ip, pathParams },
        { payload: parsed.data, assertion: envelope.assertion },
        async (tx, proof) => {
          await enforceRowPolicy(deps, def, tx.scope, principal, pathParams);
          return handler.work(tx, parsed.data, { principal, pathParams, ip, stepUp: proof, gathered });
        },
      );
      return c.json(result, statusOf(handler.successStatus, result));
    }
  }
}
