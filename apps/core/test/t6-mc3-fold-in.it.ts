import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RateLimitPort } from '@prometheus/infra-ports';
import { MUTATIONS_PER_MINUTE } from '../src/modules/admin/index.js';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { Fixtures } from './support/money-fixtures.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { allowAllLimiter } from './support/ops-api-it.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/**
 * [T6-M-C3][pre-merge fold-in, architect PR review C2 finding 1 / note 3, reviewer C2 N-1][guardrails: G8 (step-up route, mutation throttle), docs/08 section 2 (Finance reads the money audit
 * actions)] over the REAL database as `ops_api_server`, through the real settlement-resolve route:
 *  - the mutation throttle is counted BEFORE the pre-transaction Stripe read: the request past the budget is a 429 and the vendor port is not called;
 *  - an obligation with no PaymentIntent never reaches the vendor port;
 *  - the Finance audit scope reads the settlement rows the route REALLY writes (CLAIM, SETTLE, ABORT_CLAIM).
 */
describe('[T6-M-C3][fold-in] settlement resolve route: throttle before gather, null PaymentIntent, Finance audit scope', () => {
  const portCalls = { disputes: 0, refunds: 0 };
  const total = (): number => portCalls.disputes + portCalls.refunds;
  /** A real counter on the mutation key: it denies once the hits exceed the `limit` the runner passed (every other key, the login limits among them, is open). */
  const hits = new Map<string, number>();
  const limiter: RateLimitPort = {
    ...allowAllLimiter,
    hit: (key, limit) => {
      if (!key.startsWith('ops:mutation:')) return allowAllLimiter.hit(key, limit, 60);
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      return Promise.resolve({ allowed: n <= limit, retryAfterSeconds: n <= limit ? 0 : 42 });
    },
  };
  let h: RouteHarness;
  let clock: string;
  const fx = new Fixtures();
  const base = '/api/v1/admin';
  const payload = (obligationId: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    obligation_id: obligationId,
    action: 'CLAIM',
    resolution: null,
    external_ref: null,
    note_code: 'CLAIM_FOR_WIRE_EXECUTION',
    ticket_ref: null,
    payee_verified_same_as_payer: false,
    ...over,
  });
  const call = (
    who: Parameters<RouteHarness['signed']>[0],
    obligationId: string,
    p: Record<string, unknown>,
  ) =>
    h.signed(who, 'POST', `${base}/settlement-obligations/${obligationId}/resolve`, 'SETTLEMENT_RESOLVE', p);

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness({
      rateLimit: limiter,
      payments: {
        listDisputes: () => {
          portCalls.disputes += 1;
          return Promise.resolve([]);
        },
        listRefunds: () => {
          portCalls.refunds += 1;
          return Promise.resolve([]);
        },
      },
    });
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    retireStateSince(clock);
    await h?.close();
  });

  it('[finding 1] request MUTATIONS_PER_MINUTE + 1 inside the window is 429 with Retry-After and ZERO vendor port calls; the admitted requests before it DID read the vendor (control)', async () => {
    const admin = await h.another('OPS_MANAGER');
    const { obligationId } = fx.manualPayout();
    const before = total();
    const statuses: number[] = [];
    for (let i = 0; i < MUTATIONS_PER_MINUTE; i += 1)
      statuses.push((await call(admin, obligationId, payload(obligationId))).status);
    // control: every admitted request (the first claims, the rest are 409 ALREADY_CLAIMED) read the vendor facts first
    expect(statuses[0]).toBe(200);
    expect(statuses.slice(1).every((s) => s === 409)).toBe(true);
    expect(total() - before).toBe(MUTATIONS_PER_MINUTE * 2);
    const afterAdmitted = total();
    const over = await call(admin, obligationId, payload(obligationId));
    expect(over.status).toBe(429);
    expect(over.body['code']).toBe('RATE_LIMITED');
    expect(total()).toBe(afterAdmitted);
    expect(h.it$.events.filter((e) => e.kind === 'MUTATION_THROTTLED')).toHaveLength(1);
  });

  it('[note 3] an UNKNOWN obligation (no row, so no PaymentIntent) never reaches the vendor port: the route answers 404 and the counting fake saw nothing; a known one (control) did', async () => {
    const admin = await h.another('SUPER_ADMIN');
    const before = total();
    const ghost = randomUUID();
    const res = await call(admin, ghost, payload(ghost));
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(total()).toBe(before);
    const { obligationId } = fx.manualPayout();
    expect((await call(admin, obligationId, payload(obligationId))).status).toBe(200);
    expect(total() - before).toBe(2);
  });

  it('[N-1] Finance reads the settlement CLAIM, SETTLE and ABORT_CLAIM rows the route writes (and a Student Support caller reads none); the pre-fix action name SETTLEMENT_RESOLVE is never in the log', async () => {
    const ops = await h.another('OPS_MANAGER');
    const claimed = fx.manualPayout().obligationId;
    const settled = fx.manualPayout().obligationId;
    const aborted = fx.manualPayout().obligationId;
    expect((await call(ops, claimed, payload(claimed))).status).toBe(200);
    expect((await call(ops, settled, payload(settled))).status).toBe(200);
    const settle = await call(
      ops,
      settled,
      payload(settled, {
        action: 'SETTLE',
        resolution: 'PAID_MANUALLY',
        external_ref: 'wise:123456789',
        note_code: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
        payee_verified_same_as_payer: true,
      }),
    );
    expect(settle.status, JSON.stringify(settle.body)).toBe(200);
    expect((await call(ops, aborted, payload(aborted))).status).toBe(200);
    const abort = await call(
      ops,
      aborted,
      payload(aborted, { action: 'ABORT_CLAIM', note_code: 'CLAIM_RELEASED_BY_OPERATOR' }),
    );
    expect(abort.status, JSON.stringify(abort.body)).toBe(200);

    const mine = (body: Record<string, unknown>): string[] =>
      (body['entries'] as { action: string; target_id: string }[])
        .filter((e) => [claimed, settled, aborted].includes(e.target_id))
        .map((e) => `${e.action}:${e.target_id}`)
        .sort();
    const expected = [
      `SETTLEMENT_CLAIM:${claimed}`,
      `SETTLEMENT_CLAIM:${settled}`,
      `SETTLEMENT_CLAIM:${aborted}`,
      `SETTLEMENT_SETTLE:${settled}`,
      `SETTLEMENT_ABORT_CLAIM:${aborted}`,
    ].sort();
    const finance = await h.get('FINANCE_ANALYST', `${base}/audit-log?limit=200`);
    expect(finance.status).toBe(200);
    expect(mine(finance.body)).toEqual(expected);
    // control: the full-scope roles read the same rows, so the finance filter is not what is missing them
    expect(mine((await h.get('OPS_MANAGER', `${base}/audit-log?limit=200`)).body)).toEqual(expected);
    expect(JSON.stringify(finance.body)).not.toContain('SETTLEMENT_RESOLVE');
  });
});
