import { describe, expect, it } from 'vitest';
import { ADMIN_ROUTES } from '../src/modules/admin/domain/permissions.js';
import { missingRoutes, REQUIRED_SUCCESS_ROUTES, routeIdOf } from './support/route-success.js';

describe('[ENG-T8 P2, reviewer M-5] the route success evidence', () => {
  it('every route of the registry resolves from its own method and path (parameters filled), to exactly itself', () => {
    for (const r of ADMIN_ROUTES) {
      const concrete = r.path.replace(/:[A-Za-z_]+/g, 'abc123');
      expect(routeIdOf(r.method, `${concrete}?x=1`), r.id).toBe(r.id);
    }
    expect(routeIdOf('GET', '/api/v1/admin/nope')).toBeUndefined();
  });
  it('the required set is the registry minus the DENY_ALL route, GET routes included', () => {
    expect(REQUIRED_SUCCESS_ROUTES).not.toContain('EXPORT_RAW');
    expect(REQUIRED_SUCCESS_ROUTES).toContain('ME');
    expect(REQUIRED_SUCCESS_ROUTES.length).toBe(ADMIN_ROUTES.length - 1);
  });
  it('FAILING CONTROL: a route without a success line is named; a complete log names nothing', () => {
    expect(missingRoutes(['A', 'B', 'C'], 'A\nC\n')).toEqual(['B']);
    expect(missingRoutes(['A'], '')).toEqual(['A']);
    expect(missingRoutes(REQUIRED_SUCCESS_ROUTES, `${REQUIRED_SUCCESS_ROUTES.join('\n')}\n`)).toEqual([]);
  });
});
