import { appendFileSync } from 'node:fs';
import { ADMIN_ROUTES } from '../../src/modules/admin/domain/permissions.js';

/**
 * [ENG-T8 P2, reviewer P2 M-5] success evidence per ops-api route. The real-login harness appends the id of every route that answered 2xx to the file named by
 * `OPS_ROUTE_SUCCESS_LOG`; `check-route-success.ts` fails, by name, for each route that never did. A route that is only ever driven to a refusal is not proven to have the rights it needs.
 */
export const ROUTE_SUCCESS_LOG_ENV = 'OPS_ROUTE_SUCCESS_LOG';

const pattern = (path: string): RegExp =>
  new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z_]+/g, '[^/]+')}$`);

const MATCHERS = ADMIN_ROUTES.map((r) => ({ id: r.id, method: r.method, re: pattern(r.path) }));

/** The route id a request belongs to (query string ignored), or `undefined` for a path no route owns. */
export function routeIdOf(method: string, pathWithQuery: string): string | undefined {
  const path = pathWithQuery.split('?')[0] ?? '';
  return MATCHERS.find((m) => m.method === method && m.re.test(path))?.id;
}

/** Appends the route id of a 2xx answer to the log named by the environment; a no-op when the variable is unset. */
export function recordRouteSuccess(method: string, path: string, status: number): void {
  const file = process.env[ROUTE_SUCCESS_LOG_ENV];
  if (file === undefined || file === '' || status < 200 || status >= 300) return;
  const id = routeIdOf(method, path);
  if (id !== undefined) appendFileSync(file, `${id}\n`);
}

/** The route ids that must answer 2xx at least once: every route of the registry except the DENY_ALL one (it is 403 for every caller by design). */
export const REQUIRED_SUCCESS_ROUTES: readonly string[] = ADMIN_ROUTES.filter(
  (r) => r.access !== 'DENY_ALL',
).map((r) => r.id);

/** The required routes with no success line in `log`, in registry order. */
export function missingRoutes(required: readonly string[], log: string): string[] {
  const seen = new Set(log.split(/\r?\n/).filter((l) => l !== ''));
  return required.filter((id) => !seen.has(id));
}
