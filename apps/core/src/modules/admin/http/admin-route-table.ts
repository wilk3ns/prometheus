import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { ApiError } from '@prometheus/contracts';
import type { AppContext, AppEnv, AppMiddleware } from '../../../http/context.js';
import { problemResponse } from '../../../http/problem.js';
import {
  ADMIN_ROUTES,
  mayCall,
  routeKeyOf,
  tableViolations,
  type AdminRouteDef,
  type AdminRouteId,
} from '../domain/permissions.js';
import type { AdminPrincipal } from '../app/ports.js';

/** The ops-api's request body limit: 64 KB (an assertion is ~1 KB, a payload a few hundred bytes). */
export const ADMIN_BODY_LIMIT_BYTES = 64 * 1024;

export type AdminHandler = (c: AppContext, admin: AdminPrincipal | undefined) => Response | Promise<Response>;

/** Registration of `ADMIN_ROUTES` on a Hono app: the role check and the session requirement come FROM the table, never from the handler. */
export interface AdminRouteTableDeps {
  readonly app: Hono<AppEnv>;
  readonly authenticate: (authorization: string | undefined) => Promise<AdminPrincipal | undefined>;
  /** One handler per table id: a missing or an extra one fails the boot. */
  readonly handlers: Readonly<Record<AdminRouteId, AdminHandler>>;
  readonly table?: readonly AdminRouteDef[];
}

export interface RegisteredAdminRoute {
  readonly key: string;
  readonly def: AdminRouteDef;
}

export function registerAdminRoutes(deps: AdminRouteTableDeps): readonly RegisteredAdminRoute[] {
  const table = deps.table ?? ADMIN_ROUTES;
  const problems = tableViolations(table);
  const handlerIds = Object.keys(deps.handlers);
  for (const def of table) if (!handlerIds.includes(def.id)) problems.push(`${def.id}: no handler`);
  for (const id of handlerIds)
    if (!table.some((def) => def.id === id)) problems.push(`${id}: handler without a route`);
  if (problems.length > 0) throw new Error(`admin route table is invalid: ${problems.join('; ')}`);

  const registered: RegisteredAdminRoute[] = [];
  for (const def of table) {
    const handler = deps.handlers[def.id as AdminRouteId];
    const chain: AppMiddleware[] = [
      async (c, next) => {
        c.set('routeKey', routeKeyOf(def));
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
    if (def.access === 'SESSION')
      chain.push(async (c, next) => {
        const admin = await deps.authenticate(c.req.header('authorization'));
        if (admin === undefined) return problemResponse(c, new ApiError('UNAUTHENTICATED'));
        // the role gate is the table's `roles`, checked BEFORE any body is read
        if (!mayCall(def, admin.role)) return problemResponse(c, new ApiError('FORBIDDEN'));
        c.set('admin', admin);
        await next();
        return undefined;
      });
    deps.app.on([def.method], [def.path], ...chain, (c) => handler(c, c.get('admin')));
    registered.push({ key: routeKeyOf(def), def });
  }
  return registered;
}
