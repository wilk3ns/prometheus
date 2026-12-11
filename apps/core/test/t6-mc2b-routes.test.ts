import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { FLAG_ACTION_BY_KEY, FlagKey, STEP_UP_ACTIONS } from '@prometheus/contracts';
import {
  ADMIN_ROUTES,
  CAPABILITIES_WITHOUT_ROUTE_YET,
  CAPABILITY_CATALOGUE,
  defaultCapabilitiesOf,
  mayCall,
  namedCapabilities,
  resolveAction,
  tableViolations,
  type AdminRouteDef,
} from '../src/modules/admin/index.js';

/**
 * [T6 M-C2b][reviewer deviation #7 conditions (a) and (b), architect CRAWLER-PAUSED-KEY and RBAC-CONFIGURABLE section 4][guardrails: G8 `PATCH crawler.paused` is S/O and
 * every other flag S only, a FLAG_SET challenge cannot toggle crawler.paused; the table names every capability] the table v2.4.
 */
describe('[T6-M-C2b][deviation 7a] every catalogue capability is named by a route, or is on the closed list of those whose route comes later', () => {
  const named = namedCapabilities(ADMIN_ROUTES);
  const unnamed = CAPABILITY_CATALOGUE.map((c) => c.key).filter((k) => !named.has(k));

  it('the capabilities without a route are EXACTLY the list that says why and when', () => {
    expect(unnamed.sort()).toEqual(Object.keys(CAPABILITIES_WITHOUT_ROUTE_YET).sort());
  });

  it('a route may only name a capability of the catalogue (a typo would leave a route un-gated)', () => {
    const catalogue = new Set(CAPABILITY_CATALOGUE.map((c) => c.key));
    for (const key of named) expect(catalogue.has(key), key).toBe(true);
  });

  it('CONTROL (non-vacuous): dropping a route from the table makes its capability unnamed, so the list above would have to grow', () => {
    const without = ADMIN_ROUTES.filter((r) => r.id !== 'WIKI_ALLOWLIST_UPSERT');
    expect(namedCapabilities(without).has('WIKI_ALLOWLIST_UPSERT')).toBe(false);
    expect(namedCapabilities(ADMIN_ROUTES).has('WIKI_ALLOWLIST_UPSERT')).toBe(true);
    // and a capability that only a byParam value names is still counted as named
    expect(named.has('CRAWLER_PAUSE_SET')).toBe(true);
  });

  it('the canonical table is structurally valid', () => {
    expect(tableViolations(ADMIN_ROUTES)).toEqual([]);
  });
});

describe('[T6-M-C2b][deviation 7b] the byParam / FLAG_SET mapping', () => {
  const flagRoute = ADMIN_ROUTES.find((r) => r.id === 'FLAG_SET') as AdminRouteDef;

  it('crawler.paused resolves to CRAWLER_PAUSE_SET, every other key to FLAG_SET, and a prototype name is NOT a mapped key', () => {
    const binding = flagRoute.stepUp;
    if (binding === undefined) throw new Error('the FLAG_SET row has a step-up');
    expect(resolveAction(binding, { flagKey: 'crawler.paused' })).toBe('CRAWLER_PAUSE_SET');
    for (const key of [
      'cold_utm_chat_first',
      'scale_pause',
      'constructor',
      '__proto__',
      'toString',
      'hasOwnProperty',
      '',
    ])
      expect(resolveAction(binding, { flagKey: key }), key).toBe('FLAG_SET');
    expect(resolveAction(binding, {})).toBe('FLAG_SET');
    expect(Object.keys(binding.byParam?.map ?? {})).toEqual(Object.keys(FLAG_ACTION_BY_KEY));
  });

  it('G8: with the seed roles, crawler.paused is S and O, every other flag is S only', () => {
    const who = (role: Parameters<typeof defaultCapabilitiesOf>[0]) => ({
      capabilities: defaultCapabilitiesOf(role),
    });
    const flags = (role: Parameters<typeof defaultCapabilitiesOf>[0], key: string): boolean =>
      mayCall(flagRoute, who(role), { flagKey: key });
    expect(flags('SUPER_ADMIN', 'crawler.paused')).toBe(true);
    expect(flags('OPS_MANAGER', 'crawler.paused')).toBe(true);
    for (const role of ['WIKI_EDITOR', 'STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const)
      expect(flags(role, 'crawler.paused'), role).toBe(false);
    expect(flags('SUPER_ADMIN', 'cold_utm_chat_first')).toBe(true);
    for (const role of ['OPS_MANAGER', 'WIKI_EDITOR', 'STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const)
      expect(flags(role, 'cold_utm_chat_first'), role).toBe(false);
  });

  it('a FLAG_SET signature cannot move crawler.paused: its payload schema refuses the key, and the dedicated schema takes only that key', () => {
    const payload = { flag_key: 'crawler.paused', enabled: true, reason: 'pause the crawler for the audit' };
    expect(STEP_UP_ACTIONS.FLAG_SET.payload.safeParse(payload).success).toBe(false);
    expect(STEP_UP_ACTIONS.CRAWLER_PAUSE_SET.payload.safeParse(payload).success).toBe(true);
    expect(
      STEP_UP_ACTIONS.CRAWLER_PAUSE_SET.payload.safeParse({ ...payload, flag_key: 'cold_utm_chat_first' })
        .success,
    ).toBe(false);
  });

  describe('tableViolations refuses a byParam that breaks the one-action-per-route rule (each with the valid row as control)', () => {
    const withBinding = (byParam: unknown, extra: readonly AdminRouteDef[] = []): string[] =>
      tableViolations([
        ...ADMIN_ROUTES.filter((r) => r.id !== 'FLAG_SET'),
        { ...flagRoute, stepUp: { ...flagRoute.stepUp, byParam } } as AdminRouteDef,
        ...extra,
      ]);
    it('CONTROL: the real binding is valid', () => {
      expect(withBinding(flagRoute.stepUp?.byParam)).toEqual([]);
    });
    it('a param that is not in the path', () => {
      expect(withBinding({ param: 'nope', map: FLAG_ACTION_BY_KEY }).join()).toMatch(/not a path parameter/);
    });
    it('a map that names the default action, a non-catalogue name, or nothing', () => {
      expect(withBinding({ param: 'flagKey', map: { a_b: 'FLAG_SET' } }).join()).toMatch(
        /is the default action/,
      );
      expect(withBinding({ param: 'flagKey', map: { a_b: 'NOT_AN_ACTION' } }).join()).toMatch(
        /not a step-up capability/,
      );
      expect(withBinding({ param: 'flagKey', map: {} }).join()).toMatch(/maps nothing/);
    });
    it('two keys for one action, or an action another route already uses', () => {
      expect(
        withBinding({
          param: 'flagKey',
          map: { 'crawler.paused': 'CRAWLER_PAUSE_SET', other: 'CRAWLER_PAUSE_SET' },
        }).join(),
      ).toMatch(/not distinct/);
      expect(
        withBinding({ param: 'flagKey', map: { 'crawler.paused': 'WIKI_CRAWL_TRIGGER' } }).join(),
      ).toMatch(/one action governs one route/);
    });
  });
});

/**
 * [T6 M-C2b][architect CRAWLER-PAUSED-KEY: router probe] the HTTP framework hands a dotted segment to the handler unchanged, and the flag-key schema refuses the
 * malformed ones, so `PATCH /flags/crawler..paused` is a 400 at the route (the payload must carry the same key, and the key must be a FlagKey).
 */
describe('[T6-M-C2b][router probe] a dotted path parameter reaches the handler intact', () => {
  const app = new Hono();
  app.on(['PATCH'], ['/api/v1/admin/flags/:flagKey'], (c) => {
    const flagKey = c.req.param('flagKey');
    return FlagKey.safeParse(flagKey).success
      ? c.json({ flagKey })
      : c.json({ error: 'VALIDATION_FAILED' }, 400);
  });
  const patch = (key: string) => app.request(`/api/v1/admin/flags/${key}`, { method: 'PATCH' });

  it('crawler.paused arrives as flagKey = "crawler.paused"', async () => {
    const res = await patch('crawler.paused');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ flagKey: 'crawler.paused' });
  });
  it.each(['crawler..paused', 'crawler.', '.paused', 'a.b.c', 'Crawler.paused'])(
    '%s is a 400',
    async (key) => {
      expect((await patch(key)).status).toBe(400);
    },
  );
});
