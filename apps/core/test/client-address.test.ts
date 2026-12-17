import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchApp, plainHttp, startManagedServer, type ManagedServer } from '@prometheus/serve';
import { strictClientAddress, type InfraProfile } from '@prometheus/config';
import {
  ClientAddressGate,
  clientAddressPolicyOf,
  type ClientAddressPolicy,
} from '../src/http/client-address.js';
import { installCommonHttp } from '../src/http/common.js';
import type { AppEnv, Audience, RouteSpec } from '../src/http/context.js';
import { RouteTable } from '../src/http/route-table.js';

/**
 * [ENG-T8 P6-0 client address ruling][founder directive 2026-12-17: anyone anywhere can pay] a production profile refuses a request the edge gave no single valid
 * address (503 SERVICE_UNAVAILABLE) on public, app, pay and admin routes; a vendor webhook is never refused for it. The rule looks at nothing but presence and shape.
 */
const HEADER = 'x-prom-client-ip';
const REQUIRED: ClientAddressPolicy = { source: 'header', header: HEADER, required: true };

interface Probe {
  readonly app: Hono<AppEnv>;
  readonly reached: string[];
  readonly lines: Record<string, unknown>[];
  readonly advance: (ms: number) => void;
}

/** The production RouteTable with guards that record the layer that ran (a refusal must stop the request BEFORE every one of them). */
function probe(policy: ClientAddressPolicy, audiences: readonly Audience[]): Probe {
  const lines: Record<string, unknown>[] = [];
  const reached: string[] = [];
  let clock = 1_000_000;
  const gate = new ClientAddressGate(
    policy,
    (l) => lines.push(l),
    () => clock,
  );
  const app = new Hono<AppEnv>();
  installCommonHttp(app, gate);
  const layer = (name: string) => async (_c: unknown, next: () => Promise<void>) => {
    reached.push(name);
    await next();
  };
  const table = new RouteTable(app, {
    clientAddress: gate,
    authenticate: layer('authenticate'),
    requireCompletedProfile: layer('profile'),
    idempotency: () => layer('idempotency'),
    isProfileGateExempt: () => false,
  });
  for (const audience of audiences) {
    const spec: RouteSpec = {
      method: 'POST',
      path: `/r/${audience}`,
      audience,
      handler: (c) => {
        reached.push(`handler:${audience}`);
        return Promise.resolve(c.json({ ip: c.get('clientIp') ?? null }));
      },
    };
    table.add(spec);
  }
  app.get('/healthz', (c) => c.json({ status: 'ok' }));
  return {
    app,
    reached,
    lines,
    advance: (ms) => {
      clock += ms;
    },
  };
}

const post = (p: Probe, audience: string, headers: Record<string, string> = {}) =>
  p.app.request(`/r/${audience}`, { method: 'POST', headers });

describe('[ENG-T8 P6-0][proof 4] exactly one valid IP', () => {
  const accepted = [
    '1.2.3.4',
    '203.0.113.9',
    '2001:db8::1',
    '::1',
    '10.0.0.7',
    '192.168.1.1',
    '  198.51.100.4  ',
  ];
  const refused: readonly [string | undefined, 'missing' | 'multiple' | 'invalid'][] = [
    [undefined, 'missing'],
    ['', 'missing'],
    ['   ', 'missing'],
    ['1.2.3.4, 5.6.7.8', 'multiple'],
    ['5.6.7.8,1.2.3.4', 'multiple'],
    ['1.2.3.4,', 'multiple'],
    ['1.2.3.4:80', 'invalid'],
    ['[2001:db8::1]:443', 'invalid'],
    ['client.example.com', 'invalid'],
    ['1.2.3', 'invalid'],
    ['1'.repeat(200), 'invalid'],
    ['a'.repeat(200), 'invalid'],
  ];
  it.each(accepted)('accepts %j (private and IPv6 included: nothing but the shape is checked)', (v) => {
    expect(strictClientAddress(v)).toEqual({ address: v.trim() });
  });
  it.each(refused)('refuses %j as %s and never truncates it into an address', (v, fault) => {
    expect(strictClientAddress(v)).toEqual({ fault });
  });
  it('through the table: each refused value is a 503 before any layer, each accepted value reaches the handler with that address', async () => {
    for (const [v] of refused) {
      const p = probe(REQUIRED, ['public']);
      const res = await post(p, 'public', v === undefined ? {} : { [HEADER]: v });
      expect(res.status, JSON.stringify(v)).toBe(503);
      expect(p.reached).toEqual([]);
    }
    for (const v of accepted) {
      const p = probe(REQUIRED, ['public']);
      const res = await post(p, 'public', { [HEADER]: v });
      expect(res.status, v).toBe(200);
      expect(((await res.json()) as { ip: string }).ip).toBe(v.trim());
    }
  });
  it('two header lines are refused as two values (the control for the old rightmost rule, which would have taken the last)', async () => {
    const p = probe(REQUIRED, ['public']);
    const headers = new Headers();
    headers.append(HEADER, '1.2.3.4');
    headers.append(HEADER, '5.6.7.8');
    expect((await p.app.request('/r/public', { method: 'POST', headers })).status).toBe(503);
    const dev = probe({ source: 'header', header: HEADER, required: false }, ['public']);
    const res = await dev.app.request('/r/public', { method: 'POST', headers });
    expect(res.status, 'CONTROL: dev-test keeps the rightmost rule').toBe(200);
    expect(((await res.json()) as { ip: string }).ip).toBe('5.6.7.8');
  });
});

const servers: ManagedServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.shutdown('test-cleanup');
});

describe('[ENG-T8 P6-0][proof 1][proof 3][proof 5] what is refused, what never is', () => {
  it('public, app and pay are 503 SERVICE_UNAVAILABLE with a problem body that does not name the header, before authentication, profile gate, idempotency and handler', async () => {
    for (const audience of ['public', 'app', 'pay'] as const) {
      const p = probe(REQUIRED, [audience]);
      const res = await post(p, audience);
      expect(res.status, audience).toBe(503);
      expect(res.headers.get('content-type')).toContain('application/problem+json');
      const text = await res.text();
      expect(text).toContain('SERVICE_UNAVAILABLE');
      expect(text.toLowerCase()).not.toContain('client-ip');
      expect(text.toLowerCase()).not.toContain('header');
      expect(p.reached, `${audience}: no layer may run for a refused request`).toEqual([]);
      if (audience === 'pay') expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });
  it('a webhook is never refused for it: it runs and is logged as CLIENT_ADDRESS_MISSING_ON_WEBHOOK', async () => {
    const p = probe(REQUIRED, ['webhook']);
    const res = await post(p, 'webhook');
    expect(res.status).toBe(200);
    expect(p.reached).toEqual(['handler:webhook']);
    expect(p.lines).toHaveLength(1);
    expect(p.lines[0]).toMatchObject({
      event: 'CLIENT_ADDRESS_MISSING_ON_WEBHOOK',
      severity: 'P1',
      route: 'POST /r/webhook',
      reason: 'missing',
      count: 1,
    });
  });
  it('/healthz is unaffected', async () => {
    const p = probe(REQUIRED, ['public']);
    expect((await p.app.request('/healthz')).status).toBe(200);
    expect(p.lines).toEqual([]);
  });
  it('/readyz of the real managed server answers 200 without the header, while a route of the same process is 503', async () => {
    const p = probe(REQUIRED, ['public']);
    const server = await startManagedServer({
      service: 'unit',
      app: fetchApp(p.app.fetch),
      transport: plainHttp,
      port: 0,
      hostname: '127.0.0.1',
      checks: [],
      jobs: [],
      closeRuntime: () => Promise.resolve(),
      log: () => undefined,
      drainDeadlineMs: 5_000,
    });
    servers.push(server);
    const base = `http://127.0.0.1:${String(server.port)}`;
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/r/public`, { method: 'POST' })).status).toBe(503);
  });
  it('a request with a valid address runs every layer in order and logs nothing', async () => {
    const p = probe(REQUIRED, ['app']);
    expect((await post(p, 'app', { [HEADER]: '203.0.113.9' })).status).toBe(200);
    expect(p.reached).toEqual(['authenticate', 'profile', 'handler:app']);
    expect(p.lines).toEqual([]);
  });
  it('CONTROL: under a not-required policy a missing header is no refusal on any audience', async () => {
    for (const audience of ['public', 'app', 'pay', 'webhook'] as const) {
      const p = probe({ source: 'header', header: HEADER, required: false }, [audience]);
      expect((await post(p, audience)).status, audience).toBe(200);
      expect(p.lines).toEqual([]);
    }
    const socket = probe({ source: 'socket' }, ['public']);
    expect((await post(socket, 'public')).status).toBe(200);
  });
  it('an admin route (guard "admin") is refused the same way', async () => {
    const lines: Record<string, unknown>[] = [];
    const gate = new ClientAddressGate(REQUIRED, (l) => lines.push(l));
    const app = new Hono<AppEnv>();
    installCommonHttp(app, gate);
    const handler = vi.fn((c: { json: (b: unknown) => Response }) => c.json({}));
    app.on(['POST'], ['/admin/x'], gate.guard('admin'), (c) => handler(c));
    expect((await app.request('/admin/x', { method: 'POST' })).status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
    expect((await app.request('/admin/x', { method: 'POST', headers: { [HEADER]: '::1' } })).status).toBe(
      200,
    );
  });
});

describe('[ENG-T8 P6-0][proof 9] the refusal log', () => {
  it('100 refusals are one line with the route key and the reason, then the next window carries the count, and no address is ever in it', async () => {
    const p = probe(REQUIRED, ['public']);
    for (let i = 0; i < 100; i += 1) await post(p, 'public', { [HEADER]: `1.2.3.4:${String(i)}` });
    expect(p.lines).toHaveLength(1);
    expect(p.lines[0]).toEqual({
      event: 'CLIENT_ADDRESS_REFUSED',
      severity: 'P1',
      route: 'POST /r/public',
      reason: 'invalid',
      count: 1,
    });
    p.advance(60_001);
    await post(p, 'public', { [HEADER]: '1.2.3.4:1' });
    expect(p.lines).toHaveLength(2);
    expect(p.lines[1]).toMatchObject({ count: 100 });
    expect(JSON.stringify(p.lines)).not.toContain('1.2.3.4');
  });
  it('a webhook line has its own counter and does not use up the refusal line', async () => {
    const p = probe(REQUIRED, ['public', 'webhook']);
    await post(p, 'webhook');
    await post(p, 'public');
    expect(p.lines.map((l) => l['event'])).toEqual([
      'CLIENT_ADDRESS_MISSING_ON_WEBHOOK',
      'CLIENT_ADDRESS_REFUSED',
    ]);
  });
});

describe('[ENG-T8 P6-0][proof 8] the profile decides `required`, not the presence of a header', () => {
  const header = 'x-prom-client-ip';
  it.each<[InfraProfile, string | undefined, ClientAddressPolicy]>([
    ['self-hosted', header, { source: 'header', header, required: true }],
    ['azure', header, { source: 'header', header, required: true }],
    ['dev-test', header, { source: 'header', header, required: false }],
    ['dev-test', 'cf-connecting-ip', { source: 'header', header: 'cf-connecting-ip', required: false }],
    ['dev-test', undefined, { source: 'socket' }],
  ])('%s with header %s', (profile, h, expected) => {
    expect(clientAddressPolicyOf(profile, h)).toEqual(expected);
  });
  it('a production profile without the header cannot build a policy (config refuses it earlier; the two may not drift)', () => {
    expect(() => clientAddressPolicyOf('self-hosted', undefined)).toThrow(/requires a client address header/);
    expect(() => clientAddressPolicyOf('azure', undefined)).toThrow(/requires a client address header/);
  });
});
