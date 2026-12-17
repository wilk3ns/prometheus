// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { apiPath } from '@prometheus/api-client';
import { STEP_UP_ACTIONS, type StepUpActionName } from '@prometheus/contracts';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spendErrors } from '../src/modules/m6/Ledger';
import { resetCockpitState } from '../src/modules/state';
import { createQueryClient, routeTree } from '../src/router';
import { sessionState } from '../src/session';
import { parseUsdToMicros } from '../src/ui/format';
import { BY_PRICING_CODE } from '../src/ui/problem';

/** R6 cycle-1 mediums: M-7 (unknown outcome locks the request), M-8 (spend preview and reasons), M-9 (per-action payloads), M-11 (codes). */

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args) as unknown,
  startRegistration: vi.fn(),
}));

const ME = 'a0000000-0000-4000-8000-000000000001';
const ORDER = 'd0000000-0000-4000-8000-000000000001';
const OB = 'e0000000-0000-4000-8000-000000000001';
const SET = 'f0000000-0000-4000-8000-000000000001';
const ASSERTION = { id: 'c', rawId: 'c', type: 'public-key', response: {}, clientExtensionResults: {} };

type Call = { path: string; method: string; body: unknown; key: string | null };

function stubApi(
  me: { role: string; capabilities: string[] },
  answer: (path: string, method: string) => Response | 'NETWORK' | undefined,
) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req =
        input instanceof Request ? input : new Request(new URL(String(input), 'http://localhost'), init);
      const url = new URL(req.url);
      const text = req.method === 'GET' ? '' : await req.clone().text();
      calls.push({
        path: url.pathname + url.search,
        method: req.method,
        body: text === '' ? undefined : JSON.parse(text),
        key: req.headers.get('idempotency-key'),
      });
      if (url.pathname === '/api/v1/admin/me')
        return Response.json({ admin_id: ME, amr: ['webauthn'], ...me });
      if (url.pathname === '/api/v1/admin/step-up/options') return Response.json({ challenge: 'c' });
      const a = answer(url.pathname + url.search, req.method);
      if (a === 'NETWORK') throw new TypeError('Failed to fetch');
      return a ?? new Response('{"code":"FORBIDDEN","status":403}', { status: 403 });
    }),
  );
  return calls;
}

function mount(path: string) {
  const queryClient = createQueryClient();
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const options = (calls: Call[]) =>
  calls
    .filter((c) => c.path === '/api/v1/admin/step-up/options')
    .map((c) => c.body as { action_type: string; payload: unknown });

beforeEach(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto['showModal'] ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto['close'] ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
  startAuthentication.mockResolvedValue(ASSERTION);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetCockpitState();
  sessionState.value = 'unknown';
  startAuthentication.mockReset();
});

describe('M-7: a send without a server answer locks the reviewed request', () => {
  it('no Edit after a lost answer; the retry sends the SAME payload under the SAME key (control: a 4xx answer keeps Edit)', async () => {
    let lose = true;
    const calls = stubApi(
      { role: 'OPS_MANAGER', capabilities: ['MANUAL_REFUND_REQUEST'] },
      (path, method) => {
        if (method === 'POST' && path.endsWith('/refund')) {
          if (lose) return 'NETWORK';
          return Response.json({ request_id: 'x', status: 'APPROVED', created: false }, { status: 200 });
        }
        return undefined;
      },
    );
    mount('/m6/orders');
    fireEvent.input(await screen.findByLabelText('ORDER ID'), { target: { value: ORDER } });
    fireEvent.input(screen.getByLabelText(/RETYPE THE LAST 4/), { target: { value: ORDER.slice(-4) } });
    fireEvent.click(screen.getByRole('button', { name: 'Request refund…' }));
    fireEvent.input(await screen.findByLabelText('AMOUNT (EUR)'), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText('REASON CODE'), { target: { value: 'DUPLICATE_CHARGE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & request refund/ }));
    expect(await screen.findByTestId('unknown-outcome')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    lose = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry the same request (passkey)' }));
    await waitFor(() => expect(calls.filter((c) => c.path.endsWith('/refund'))).toHaveLength(2));
    const [a, b] = calls.filter((c) => c.path.endsWith('/refund'));
    expect((b?.body as { payload: unknown }).payload).toEqual((a?.body as { payload: unknown }).payload);
    expect(b?.key).toBe(a?.key);
  });

  it('control: a server refusal (4xx) is an answer, so Edit stays', async () => {
    stubApi({ role: 'OPS_MANAGER', capabilities: ['MANUAL_REFUND_REQUEST'] }, (path, method) =>
      method === 'POST' && path.endsWith('/refund')
        ? Response.json({ code: 'NOT_FOUND', status: 404, title: 'x' }, { status: 404 })
        : undefined,
    );
    mount('/m6/orders');
    fireEvent.input(await screen.findByLabelText('ORDER ID'), { target: { value: ORDER } });
    fireEvent.input(screen.getByLabelText(/RETYPE THE LAST 4/), { target: { value: ORDER.slice(-4) } });
    fireEvent.click(screen.getByRole('button', { name: 'Request refund…' }));
    fireEvent.input(await screen.findByLabelText('AMOUNT (EUR)'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('REASON CODE'), { target: { value: 'DUPLICATE_CHARGE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & request refund/ }));
    await screen.findByRole('alert');
    expect(screen.queryByTestId('unknown-outcome')).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
  });
});

describe('M-8: channel spend says what it will save and why Save is disabled', () => {
  it('a comma, an exponent and a sign are refused in words; a valid figure is previewed in dollars', () => {
    for (const typed of ['1,500', '1e3', '-5', '75.1234567']) {
      expect(parseUsdToMicros(typed)).toBeNull();
      expect(
        spendErrors({ day: '2026-12-14', channel: 'meta', utm: 'ig', amount: typed, micros: null }).amount,
      ).toMatch(/no comma, sign or exponent/);
    }
    expect(
      spendErrors({ day: '2026-12-14', channel: 'meta', utm: 'ig', amount: '750.00', micros: 750_000_000 }),
    ).toEqual({});
  });

  it('the dialog previews the parsed figure before Save (control: nothing previewed while invalid)', async () => {
    stubApi(
      { role: 'FINANCE_ANALYST', capabilities: ['REFUND_LEDGER_READ', 'CHANNEL_SPEND_WORK'] },
      (path) =>
        path.startsWith('/api/v1/admin/economics/channel-spend') ? Response.json({ rows: [] }) : undefined,
    );
    mount('/m6/spend');
    fireEvent.click(await screen.findByRole('button', { name: /Enter spend/ }));
    expect(await screen.findByTestId('spend-needed')).toBeTruthy();
    expect(screen.queryByTestId('spend-preview')).toBeNull();
    fireEvent.input(screen.getByLabelText('DAY (UTC)'), { target: { value: '2026-12-13' } });
    fireEvent.input(screen.getByLabelText('SPEND (USD)'), { target: { value: '75000' } });
    fireEvent.input(screen.getByLabelText(/CHANNEL/), { target: { value: 'meta' } });
    fireEvent.input(screen.getByLabelText('UTM SOURCE'), { target: { value: 'ig' } });
    expect((await screen.findByTestId('spend-preview')).textContent).toContain('$75,000.00');
  });
});

interface Case {
  readonly action: StepUpActionName;
  readonly caps: string[];
  readonly path: string;
  readonly answer: (path: string, method: string) => Response | undefined;
  readonly open: () => Promise<void>;
  readonly verb: RegExp;
  readonly route: string;
  readonly payload: Record<string, unknown>;
}

const fill = async (label: RegExp, value: string) =>
  fireEvent.input(await screen.findByLabelText(label), { target: { value } });

const CASES: readonly Case[] = [
  {
    action: 'SIBLING_CARD_OVERRIDE',
    caps: ['SIBLING_CARD_OVERRIDE'],
    path: '/m6/orders',
    answer: (p, m) =>
      m === 'POST' && p.endsWith('/resolve-sibling-hold')
        ? Response.json({ order_id: ORDER, released: 1 })
        : undefined,
    open: async () => {
      fireEvent.input(await screen.findByLabelText('ORDER ID'), { target: { value: ORDER } });
      fireEvent.input(screen.getByLabelText(/RETYPE THE LAST 4/), { target: { value: ORDER.slice(-4) } });
      fireEvent.click(screen.getByRole('button', { name: 'Release sibling hold…' }));
      await fill(/MANDATORY AUDIT REASON/, '  siblings verified by passport scan  ');
      fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    },
    verb: /Sign with passkey & release/,
    route: apiPath`/api/v1/admin/orders/${ORDER}/resolve-sibling-hold`,
    payload: { order_id: ORDER, reason: 'siblings verified by passport scan' },
  },
  {
    action: 'ORDER_PII_REDACT',
    caps: ['ORDER_PII_REDACT'],
    path: '/m6/orders',
    answer: (p, m) =>
      m === 'POST' && p.endsWith('/pii-redact') ? Response.json({ order_id: ORDER, redacted: 1 }) : undefined,
    open: async () => {
      fireEvent.input(await screen.findByLabelText('ORDER ID'), { target: { value: ORDER } });
      fireEvent.input(screen.getByLabelText(/RETYPE THE LAST 4/), { target: { value: ORDER.slice(-4) } });
      fireEvent.click(screen.getByRole('button', { name: 'Redact order PII…' }));
      await fill(/MANDATORY AUDIT REASON/, 'erasure request');
      fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    },
    verb: /Sign with passkey & redact/,
    route: apiPath`/api/v1/admin/orders/${ORDER}/pii-redact`,
    payload: { order_id: ORDER, reason: 'erasure request' },
  },
  {
    action: 'OPS_MAIL_RESEND',
    caps: ['REFUND_LEDGER_READ', 'OPS_MAIL_RESEND'],
    path: '/m6/settlement',
    answer: (p, m) => {
      if (p.startsWith('/api/v1/admin/settlement-obligations?'))
        return Response.json({
          scope: 'NEEDS_HUMAN',
          obligations: [
            {
              id: OB,
              kind: 'MANUAL_PAYOUT',
              status: 'NEEDS_HUMAN',
              order_id: null,
              amount_eur_cents: 4900,
              reason_code: 'REFUND_FAILED',
              attempts: 3,
              ops_resolution: null,
              dispute_status: null,
              last_error: null,
              created_at: '2026-12-14T00:00:00Z',
              updated_at: '2026-12-14T00:00:00Z',
            },
          ],
        });
      return m === 'POST' ? Response.json({ obligation_id: OB, enqueued: true }) : undefined;
    },
    open: async () => {
      fireEvent.click(
        within(await screen.findByTestId('settlement-table')).getByRole('button', { name: /^Resend mail…/ }),
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Review payload →' }));
    },
    verb: /Sign with passkey & resend/,
    route: apiPath`/api/v1/admin/settlement-obligations/${OB}/mail-resend`,
    payload: { source_obligation_id: OB, template: 'manual' },
  },
  {
    action: 'BREAKER_CLEAR',
    caps: ['TELEMETRY_READ', 'BREAKER_CLEAR'],
    path: '/m2',
    answer: (p, m) => {
      if (p === '/api/v1/admin/telemetry/ai')
        return Response.json({ window_days: 7, subsystems: [], daily_cost_usd: [] });
      if (p === '/api/v1/admin/breakers')
        return Response.json({ breakers: [{ breaker_id: 'CB-03', state: 'RED', metrics: {} }] });
      if (p === '/api/v1/admin/flags') return Response.json({ flags: [] });
      return m === 'POST' ? Response.json({ breaker_id: 'CB-03', state: 'GREEN' }) : undefined;
    },
    open: async () => {
      fireEvent.click(
        within(await screen.findByTestId('breaker-table')).getByRole('button', { name: /^Clear…/ }),
      );
      await fill(/MANDATORY AUDIT REASON/, 'CAC back under ceiling');
      fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    },
    verb: /Sign with passkey & clear/,
    route: '/api/v1/admin/breakers/CB-03/clear',
    payload: { breaker_id: 'CB-03', reason: 'CAC back under ceiling' },
  },
  {
    action: 'CRAWLER_PAUSE_SET',
    caps: ['TELEMETRY_READ', 'CRAWLER_PAUSE_SET'],
    path: '/m2',
    answer: (p, m) => {
      if (p === '/api/v1/admin/telemetry/ai')
        return Response.json({ window_days: 7, subsystems: [], daily_cost_usd: [] });
      if (p === '/api/v1/admin/breakers') return Response.json({ breakers: [] });
      if (p === '/api/v1/admin/flags')
        return Response.json({
          flags: [
            {
              flag_key: 'crawler.paused',
              enabled: false,
              source: 'DEFAULT',
              reason: null,
              updated_at: '2026-12-14T00:00:00Z',
              step_up_action: 'CRAWLER_PAUSE_SET',
            },
          ],
        });
      return m === 'PATCH'
        ? Response.json({ flag_key: 'crawler.paused', enabled: true, changed: true })
        : undefined;
    },
    open: async () => {
      fireEvent.click(await screen.findByRole('button', { name: /crawler\.paused/ }));
      await fill(/MANDATORY AUDIT REASON/, 'proxy blocks spiking');
      fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    },
    verb: /Sign with passkey/,
    route: '/api/v1/admin/flags/crawler.paused',
    payload: { flag_key: 'crawler.paused', enabled: true, reason: 'proxy blocks spiking' },
  },
  {
    action: 'ROLE_PERMISSIONS_RESET',
    caps: ['ROLE_PERMISSIONS_READ', 'ROLE_PERMISSIONS_RESET'],
    path: '/m6/roles',
    answer: (p, m) => {
      if (p === '/api/v1/admin/role-permissions') return Response.json({ epoch: 4, capabilities: [] });
      return m === 'POST' ? Response.json({ epoch: 5, changed: [] }) : undefined;
    },
    open: async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Reset all to the docs/08 seed…' }));
      await fill(/REASON/, 'restore the seed');
      fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    },
    verb: /Sign with passkey & reset/,
    route: '/api/v1/admin/role-permissions/reset',
    payload: { expected_epoch: 4, reason: 'restore the seed' },
  },
  {
    action: 'PRICE_SET_CANCEL',
    caps: ['PRICE_CATALOG_READ', 'PRICE_SET_CANCEL'],
    path: '/m6/pricing',
    answer: (p, m) => {
      if (p === '/api/v1/admin/pricing/catalogs')
        return Response.json({
          current: [],
          scheduled: [
            {
              id: SET,
              catalog: 'OPTION_C_VAT_INCLUSIVE',
              t1_eur_cents: 5000,
              t2_eur_cents: 7300,
              t3_eur_cents: 9600,
              effective_from: '2027-01-10T09:00:00+00:00',
              status: 'SCHEDULED',
              source: 'BACKOFFICE',
              reason_code: 'CORRECTION',
              based_on_id: null,
              proposed_by_admin_id: null,
              proposed_at: '2026-12-01T00:00:00Z',
              decided_by_admin_id: null,
              decided_at: null,
              active: false,
            },
          ],
          proposals: [],
        });
      if (p === '/api/v1/admin/pricing/history') return Response.json({ entries: [] });
      return m === 'POST' ? Response.json({ id: SET, status: 'CANCELLED' }) : undefined;
    },
    open: async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel…' }));
    },
    verb: /Sign with passkey & cancel the list/,
    route: apiPath`/api/v1/admin/pricing/sets/${SET}/cancel`,
    payload: { id: SET },
  },
];

describe('M-9: each step-up action signs exactly its contract payload and sends that object to its own route', () => {
  for (const c of CASES)
    it(c.action, async () => {
      const calls = stubApi({ role: 'SUPER_ADMIN', capabilities: c.caps }, c.answer);
      mount(c.path);
      await c.open();
      fireEvent.click(await screen.findByRole('button', { name: c.verb }));
      await waitFor(() => expect(calls.some((x) => x.path === c.route && x.method !== 'GET')).toBe(true));
      const [signed] = options(calls);
      expect(signed?.action_type).toBe(c.action);
      expect(signed?.payload).toEqual(c.payload);
      expect(STEP_UP_ACTIONS[c.action].payload.safeParse(signed?.payload).success).toBe(true);
      const sent = calls.find((x) => x.path === c.route && x.method !== 'GET');
      expect((sent?.body as { payload: unknown }).payload).toEqual(signed?.payload);
    });
});

describe('M-11: price refusals are matched by the server’s stable codes, both ways', () => {
  it('every REFUSAL_STATUS code of pricing-services.ts has words here, and nothing else does', () => {
    const source = readFileSync(
      join(import.meta.dirname, '../../core/src/modules/admin/app/pricing-services.ts'),
      'utf8',
    );
    const block = /const REFUSAL_STATUS[^{]*\{([\s\S]*?)\n\};/.exec(source)?.[1] ?? '';
    const serverCodes = [...block.matchAll(/^\s{2}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]).sort();
    expect(serverCodes.length).toBeGreaterThan(5);
    expect(Object.keys(BY_PRICING_CODE).sort()).toEqual(serverCodes);
  });
});

describe('R5a cycle-3 batch', () => {
  it("C-12 (closes M-10): with the order read, an action is offered only on the order the server SHOWS; it signs that order's id (controls: typed only, unknown reference, edited after lookup)", async () => {
    const shown = {
      id: ORDER,
      order_ref: 'PRM-7Q2K',
      applicant_id: '0190a0a0-0000-7000-8000-00000000aaaa',
      status: 'PAID',
      order_kind: 'STUDENT',
      paid_by_role: 'STUDENT',
      catalog_used: 'PRIMARY',
      promo_code: null,
      list_subtotal_eur_cents: 23000,
      promo_discount_eur_cents: 0,
      gross_eur_cents: 23000,
      vat_eur_cents: 0,
      net_eur_cents: 23000,
      has_payment_intent: true,
      close_reason: null,
      created_at: '2026-12-10T10:00:00.000Z',
      paid_at: '2026-12-10T10:05:00.000Z',
      closed_at: null,
      payment_window_expires_at: '2026-12-10T10:30:00.000Z',
      items: [],
    };
    const calls = stubApi(
      { role: 'SUPER_ADMIN', capabilities: ['REFUND_LEDGER_READ', 'ORDER_PII_REDACT'] },
      (path, method) => {
        if (method === 'GET' && path.startsWith('/api/v1/admin/orders?'))
          return Response.json({ orders: path.includes('ref=PRM-7Q2K') ? [shown] : [] });
        if (method === 'POST' && path.endsWith('/pii-redact'))
          return Response.json({ order_id: ORDER, redacted: 1 });
        return undefined;
      },
    );
    mount('/m6/orders');
    const input = await screen.findByLabelText('ORDER ID OR REFERENCE');
    const redact = screen.getByRole<HTMLButtonElement>('button', { name: 'Redact order PII…' });
    expect(screen.queryByLabelText(/RETYPE THE LAST 4/)).toBeNull(); // the interim guard is gone for a role that reads orders
    fireEvent.input(input, { target: { value: 'PRM-0000' } });
    expect(redact.disabled).toBe(true); // control: typed, not shown
    fireEvent.click(screen.getByRole('button', { name: 'Look up order' }));
    expect(await screen.findByText('No order has this reference.')).toBeTruthy();
    expect(redact.disabled).toBe(true); // control: nothing answered
    fireEvent.input(input, { target: { value: 'PRM-7Q2K' } });
    fireEvent.click(screen.getByRole('button', { name: 'Look up order' }));
    const card = await screen.findByTestId('order-shown');
    expect(card.textContent).toContain('PRM-7Q2K');
    expect(card.textContent).toContain(ORDER);
    expect(card.textContent).toContain('PAID');
    expect(redact.disabled).toBe(false);
    expect(calls.some((c) => c.path === apiPath`/api/v1/admin/orders?ref=${'PRM-7Q2K'}&limit=${2}`)).toBe(
      true,
    );
    fireEvent.input(input, { target: { value: 'PRM-7Q2L' } });
    expect(redact.disabled).toBe(true); // control: an edited reference is a different order until looked up
    fireEvent.input(input, { target: { value: 'PRM-7Q2K' } });
    fireEvent.click(screen.getByRole('button', { name: 'Look up order' }));
    await screen.findByTestId('order-shown');
    fireEvent.click(screen.getByRole('button', { name: 'Redact order PII…' }));
    await fill(/MANDATORY AUDIT REASON/, 'erasure request');
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & redact/ }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/pii-redact'))).toBe(true));
    expect(calls.find((c) => c.path.endsWith('/pii-redact'))?.path).toBe(
      apiPath`/api/v1/admin/orders/${ORDER}/pii-redact`,
    );
  });

  it('M-10 fallback: a role WITHOUT the order read keeps the interim guard (control: a wrong tail keeps it disabled)', async () => {
    stubApi({ role: 'SUPER_ADMIN', capabilities: ['ORDER_PII_REDACT'] }, () => undefined);
    mount('/m6/orders');
    fireEvent.input(await screen.findByLabelText('ORDER ID'), { target: { value: ORDER } });
    const redact = screen.getByRole<HTMLButtonElement>('button', { name: 'Redact order PII…' });
    expect(redact.disabled).toBe(true);
    fireEvent.input(screen.getByLabelText(/RETYPE THE LAST 4/), { target: { value: '0000' } });
    expect(redact.disabled).toBe(true);
    fireEvent.input(screen.getByLabelText(/RETYPE THE LAST 4/), { target: { value: ORDER.slice(-4) } });
    expect(redact.disabled).toBe(false);
  });

  it('the experiment change stays disabled until the auto-halt exists (coordinator ruling)', async () => {
    const { EXPERIMENT_PATCH_TAKES_REASON } = await import('../src/modules/m8/Observatory');
    expect(EXPERIMENT_PATCH_TAKES_REASON).toBe(false);
  });
});
