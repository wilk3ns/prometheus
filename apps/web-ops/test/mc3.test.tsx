// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import {
  PRICE_REASON_CODES as CONTRACT_PRICE_REASONS,
  PriceInstant,
  ADMIN_ROLES,
  ChannelSpendInput,
  PROMO_BOUNTY_MAX_CENTS as CONTRACT_BOUNTY,
  PROMO_KINDS as CONTRACT_KINDS,
  PromoCodeShape,
  STEP_UP_ACTIONS,
  MANUAL_REFUND_MAX_CENTS as CONTRACT_MAX,
  MANUAL_REFUND_REASON_CODES as CONTRACT_CODES,
} from '@prometheus/contracts';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { firstArea, visibleAreas } from '../src/modules/m6/areas';
import { CANON_ROLES, canonical } from '../src/modules/m6/governance-data';
import { PRICE_REASON_CODES, instantOfUtcInput, signedInstant } from '../src/modules/m6/pricing-data';
import {
  CHANNEL_SHAPE,
  MAIL_TEMPLATES,
  PROMO_BOUNTY_MAX_CENTS,
  PROMO_CODE_SHAPE,
  PROMO_KINDS,
  SETTLEMENT_ACTIONS,
  SETTLEMENT_NOTE_CODES,
  SETTLEMENT_RESOLUTIONS,
  UTM_SHAPE,
} from '../src/modules/m6/ledger-data';
import {
  MANUAL_REFUND_MAX_CENTS,
  MANUAL_REFUND_REASON_CODES,
  refundAmountError,
} from '../src/modules/m6/money';
import { resetCockpitState } from '../src/modules/state';
import { createQueryClient, routeTree } from '../src/router';
import { sessionState } from '../src/session';

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args) as unknown,
  startRegistration: vi.fn(),
}));

const ME = 'a0000000-0000-4000-8000-000000000001';
const REQUEST = 'c0000000-0000-4000-8000-000000000001';
const ORDER = 'd0000000-0000-4000-8000-000000000001';
const ASSERTION = { id: 'c', rawId: 'c', type: 'public-key', response: {}, clientExtensionResults: {} };

type Call = { path: string; method: string; body: unknown; key: string | null };

function stubApi(
  me: { role: string; capabilities: string[] },
  answer: (path: string, method: string) => Response | undefined,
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
      return (
        answer(url.pathname + url.search, req.method) ??
        new Response('{"code":"FORBIDDEN","status":403}', { status: 403 })
      );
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
  return router;
}

const optionsOf = (calls: Call[]) =>
  calls.find((c) => c.path === '/api/v1/admin/step-up/options')?.body as
    { action_type: string; payload: unknown } | undefined;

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

describe('M6 model', () => {
  it('the bundle copies of the money caps are the contracts', () => {
    expect(MANUAL_REFUND_MAX_CENTS).toBe(CONTRACT_MAX);
    expect([...MANUAL_REFUND_REASON_CODES]).toEqual([...CONTRACT_CODES]);
  });

  it('the bundle copies of the ledger rules are the contracts', () => {
    expect([...PROMO_KINDS]).toEqual([...CONTRACT_KINDS]);
    expect(PROMO_BOUNTY_MAX_CENTS).toBe(CONTRACT_BOUNTY);
    expect(PROMO_CODE_SHAPE.source).toBe(PromoCodeShape.source);
    const settle = STEP_UP_ACTIONS.SETTLEMENT_RESOLVE.payload.shape;
    // ENG-T8 P13: the retry signs the same action on its own route; the resolve form must not offer it (400 there)
    expect([...SETTLEMENT_ACTIONS, 'RETRY_NOW']).toEqual(settle.action.options);
    expect([...SETTLEMENT_NOTE_CODES, 'RETRY_AFTER_CAUSE_FIXED']).toEqual(settle.note_code.options);
    expect([...SETTLEMENT_RESOLUTIONS]).toEqual(settle.resolution.unwrap().options);
    expect([...MAIL_TEMPLATES]).toEqual(STEP_UP_ACTIONS.OPS_MAIL_RESEND.payload.shape.template.options);
    for (const [channel, utm, ok] of [
      ['meta', 'ig.story', true],
      ['Meta', 'ig', false],
      ['m', 'ig', false],
    ] as const) {
      const parsed = ChannelSpendInput.safeParse({
        day: '2026-12-01',
        channel,
        utm_source: utm,
        spend_usd_micros: 1,
      }).success;
      expect(parsed).toBe(ok);
      expect(CHANNEL_SHAPE.test(channel) && channel.length >= 2 && UTM_SHAPE.test(utm)).toBe(ok);
    }
  });

  it('the refund amount rule: 1..100000 cents', () => {
    expect(refundAmountError(1)).toBeNull();
    expect(refundAmountError(100_000)).toBeNull();
    expect(refundAmountError(100_001)).not.toBeNull();
    expect(refundAmountError(0)).not.toBeNull();
    expect(refundAmountError(null)).not.toBeNull();
  });

  it('shows each role only its sub-areas (Student Support: order actions only; Finance: no order action)', () => {
    const support = new Set(['MANUAL_REFUND_REQUEST']);
    expect(visibleAreas(support).map((a) => a.id)).toEqual(['orders']);
    expect(firstArea(support)).toBe('orders');
    const finance = new Set(['REFUND_LEDGER_READ', 'PRICE_CATALOG_READ', 'AUDIT_LOG_READ']);
    expect(visibleAreas(finance).map((a) => a.id)).not.toContain('orders');
    expect(firstArea(finance)).toBe('refunds');
    expect(firstArea(new Set())).toBeNull();
  });
});

const PENDING = {
  id: REQUEST,
  category: 'MANUAL',
  group_key: 'OPS_MANUAL:abc',
  amount_eur_cents: 4900,
  age_seconds: 600,
  legs: 1,
};

describe('refund approvals', () => {
  it('approve signs exactly {request_id, group_key, amount_eur_cents} and sends that object', async () => {
    const calls = stubApi(
      { role: 'OPS_MANAGER', capabilities: ['REFUND_LEDGER_READ', 'REFUND_APPROVE'] },
      (path, method) => {
        if (path === '/api/v1/admin/refund-requests') return Response.json({ requests: [PENDING] });
        if (method === 'POST') return Response.json({ request_id: REQUEST, newly_approved: 1, legs: 1 });
        return undefined;
      },
    );
    mount('/m6');
    fireEvent.click(
      within(await screen.findByTestId('refunds-table')).getByRole('button', { name: /^Approve…/ }),
    );
    expect((await screen.findByTestId('signed-payload')).textContent).toContain('4900 (€49.00)');
    fireEvent.click(screen.getByRole('button', { name: /Sign with passkey & approve/ }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/approve'))).toBe(true));
    const sent = calls.find((c) => c.path.endsWith('/approve'));
    expect(optionsOf(calls)?.action_type).toBe('REFUND_APPROVE');
    expect(optionsOf(calls)?.payload).toEqual({
      request_id: REQUEST,
      group_key: 'OPS_MANUAL:abc',
      amount_eur_cents: 4900,
    });
    expect((sent?.body as { payload: unknown }).payload).toEqual(optionsOf(calls)?.payload);
    expect(sent?.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('the database’s four-eyes refusal is shown in words; a role without REFUND_APPROVE is offered no approval (control)', async () => {
    stubApi(
      { role: 'OPS_MANAGER', capabilities: ['REFUND_LEDGER_READ', 'REFUND_APPROVE'] },
      (path, method) => {
        if (path === '/api/v1/admin/refund-requests') return Response.json({ requests: [PENDING] });
        if (method === 'POST')
          return Response.json(
            { code: 'FORBIDDEN', status: 403, title: 'x', detail: 'IS_CREATOR' },
            { status: 403 },
          );
        return undefined;
      },
    );
    mount('/m6/refunds');
    fireEvent.click(
      within(await screen.findByTestId('refunds-table')).getByRole('button', { name: /^Approve…/ }),
    );
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & approve/ }));
    expect(await screen.findByText(/Four-eyes rule/)).toBeTruthy();
    cleanup();
    stubApi({ role: 'FINANCE_ANALYST', capabilities: ['REFUND_LEDGER_READ'] }, (path) =>
      path === '/api/v1/admin/refund-requests' ? Response.json({ requests: [PENDING] }) : undefined,
    );
    mount('/m6/refunds');
    expect(await screen.findByTestId('refunds-table')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Approve…/ })).toBeNull();
  });
});

describe('order actions', () => {
  it('a refund over €1,000 is never frozen; a valid one keeps its request id across Edit and shows the server’s queue reason', async () => {
    const calls = stubApi(
      { role: 'OPS_MANAGER', capabilities: ['MANUAL_REFUND_REQUEST', 'REFUND_APPROVE'] },
      (path, method) =>
        method === 'POST' && path.endsWith('/refund')
          ? Response.json(
              { request_id: 'x', status: 'PENDING_APPROVAL', queued_reason: 'CAP_EXCEEDED', created: true },
              { status: 201 },
            )
          : undefined,
    );
    mount('/m6/orders');
    const request = await screen.findByRole<HTMLButtonElement>('button', { name: 'Request refund…' });
    expect(request.disabled).toBe(true); // control: no order id yet
    fireEvent.input(screen.getByLabelText('ORDER ID'), { target: { value: ORDER } });
    fireEvent.input(screen.getByLabelText(/RETYPE THE LAST 4/), { target: { value: ORDER.slice(-4) } });
    fireEvent.click(request);
    fireEvent.input(await screen.findByLabelText('AMOUNT (EUR)'), { target: { value: '1000.01' } });
    fireEvent.change(screen.getByLabelText('REASON CODE'), { target: { value: 'DUPLICATE_CHARGE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    expect(await screen.findByText(/at most €1,000.00/)).toBeTruthy();
    expect(screen.queryByTestId('signed-payload')).toBeNull();
    fireEvent.input(screen.getByLabelText('AMOUNT (EUR)'), { target: { value: '150' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    const first = (await screen.findByTestId('signed-payload')).textContent ?? '';
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    const again = (await screen.findByTestId('signed-payload')).textContent ?? '';
    expect(again).toBe(first);
    fireEvent.click(screen.getByRole('button', { name: /Sign with passkey & request refund/ }));
    expect((await screen.findByTestId('refund-answer')).textContent).toContain(
      'above your self-approval ceiling',
    );
    const payload = optionsOf(calls)?.payload as Record<string, unknown>;
    expect(payload).toMatchObject({
      order_id: ORDER,
      amount_eur_cents: 15_000,
      reason_code: 'DUPLICATE_CHARGE',
    });
    expect(Object.keys(payload).sort()).toEqual([
      'amount_eur_cents',
      'order_id',
      'reason_code',
      'request_id',
    ]);
    expect(first).toContain(String(payload['request_id']));
    expect((calls.find((c) => c.path.endsWith('/refund'))?.body as { payload: unknown }).payload).toEqual(
      payload,
    );
  });

  it('Student Support sees only the refund request (control: no sibling release, no redaction)', async () => {
    stubApi(
      { role: 'STUDENT_SUPPORT', capabilities: ['MANUAL_REFUND_REQUEST', 'INBOX_READ'] },
      () => undefined,
    );
    mount('/m6');
    expect(await screen.findByRole('button', { name: 'Request refund…' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Release sibling hold…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Redact order PII…' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Refund Approvals' })).toBeNull();
  });
});

describe('promo mint and settlement payloads', () => {
  it('an empty bounty is OMITTED from the signed payload, never sent as null', async () => {
    const calls = stubApi(
      { role: 'OPS_MANAGER', capabilities: ['REFUND_LEDGER_READ', 'PROMO_MINT'] },
      (path, method) => {
        if (path.startsWith('/api/v1/admin/promos?')) return Response.json({ promos: [] });
        if (method === 'POST')
          return Response.json({ code: 'IELTS-BAKU-1', kind: 'IELTS_PARTNER' }, { status: 201 });
        return undefined;
      },
    );
    mount('/m6/promos');
    fireEvent.click(await screen.findByRole('button', { name: 'Mint code…' }));
    fireEvent.input(screen.getByLabelText('CODE (A–Z, 0–9, -)'), { target: { value: 'ielts-baku-1' } });
    fireEvent.input(screen.getByLabelText(/BENEFICIARY REF/), { target: { value: 'partner.baku01' } });
    fireEvent.input(screen.getByLabelText(/MANDATORY AUDIT REASON/), { target: { value: 'new partner' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    expect((await screen.findByTestId('signed-payload')).textContent).not.toContain('partner_bounty_cents');
    fireEvent.click(screen.getByRole('button', { name: /Sign with passkey & mint/ }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/admin/promos')).toBe(true),
    );
    expect(optionsOf(calls)?.payload).toEqual({
      code: 'IELTS-BAKU-1',
      kind: 'IELTS_PARTNER',
      beneficiary_ref: 'partner.baku01',
      reason: 'new partner',
    });
    expect(STEP_UP_ACTIONS.PROMO_MINT.payload.safeParse(optionsOf(calls)?.payload).success).toBe(true);
  });

  it('a settlement claim sends nulls for the empty references and passes the contract schema', async () => {
    const OB = 'e0000000-0000-4000-8000-000000000001';
    const row = {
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
    };
    const calls = stubApi(
      { role: 'OPS_MANAGER', capabilities: ['REFUND_LEDGER_READ', 'SETTLEMENT_RESOLVE'] },
      (path, method) => {
        if (path.startsWith('/api/v1/admin/settlement-obligations?'))
          return Response.json({ scope: 'NEEDS_HUMAN', obligations: [row] });
        if (method === 'POST')
          return Response.json({ obligation_id: OB, action: 'CLAIM', credits_released: false });
        return undefined;
      },
    );
    mount('/m6/settlement');
    fireEvent.click(
      within(await screen.findByTestId('settlement-table')).getByRole('button', { name: /^Resolve…/ }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & resolve/ }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/resolve'))).toBe(true));
    const payload = optionsOf(calls)?.payload;
    expect(payload).toEqual({
      obligation_id: OB,
      action: 'CLAIM',
      resolution: null,
      external_ref: null,
      note_code: 'CLAIM_FOR_WIRE_EXECUTION',
      ticket_ref: null,
      payee_verified_same_as_payer: false,
    });
    expect(STEP_UP_ACTIONS.SETTLEMENT_RESOLVE.payload.safeParse(payload).success).toBe(true);
  });
});

describe('roles & permissions', () => {
  it('the canonical role order is the contracts roles in code-point order, SUPER_ADMIN always in', () => {
    expect([...CANON_ROLES]).toEqual([...ADMIN_ROLES].sort());
    expect(canonical(['WIKI_EDITOR', 'FINANCE_ANALYST'])).toEqual([
      'FINANCE_ANALYST',
      'SUPER_ADMIN',
      'WIKI_EDITOR',
    ]);
    expect(
      STEP_UP_ACTIONS.ROLE_PERMISSION_SET.payload.shape.roles.safeParse(canonical(['OPS_MANAGER'])).success,
    ).toBe(true);
  });

  it('an edit signs the canonical set and the version it was read at; outside-ceiling roles cannot be picked (control)', async () => {
    const row = {
      capability: 'CHANNEL_SPEND_WORK',
      kind: 'ROUTE',
      roles: ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN'],
      default_roles: ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN'],
      ceiling: ['FINANCE_ANALYST', 'OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN'],
      locks: [],
      version: 7,
      updated_at: '2026-12-14T00:00:00Z',
      updated_by_admin_id: null,
      routes: ['CHANNEL_SPEND_SET'],
      disclosure: null,
    };
    const calls = stubApi(
      { role: 'SUPER_ADMIN', capabilities: ['ROLE_PERMISSIONS_READ', 'ROLE_PERMISSION_SET'] },
      (path, method) => {
        if (path === '/api/v1/admin/role-permissions')
          return Response.json({ epoch: 3, capabilities: [row] });
        if (method === 'PUT')
          return Response.json({
            capability: row.capability,
            roles: ['OPS_MANAGER', 'SUPER_ADMIN'],
            version: 8,
          });
        return undefined;
      },
    );
    mount('/m6/roles');
    fireEvent.click(within(await screen.findByTestId('roles-table')).getByRole('button', { name: /^Edit…/ }));
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /WIKI_EDITOR/ }).disabled).toBe(true);
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /SUPER_ADMIN/ }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /FINANCE_ANALYST/ }));
    fireEvent.input(screen.getByLabelText(/MANDATORY AUDIT REASON/), {
      target: { value: 'ops enters spend' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & change/ }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(optionsOf(calls)?.payload).toEqual({
      capability: 'CHANNEL_SPEND_WORK',
      roles: ['OPS_MANAGER', 'SUPER_ADMIN'],
      expected_version: 7,
      reason: 'ops enters spend',
    });
    expect(STEP_UP_ACTIONS.ROLE_PERMISSION_SET.payload.safeParse(optionsOf(calls)?.payload).success).toBe(
      true,
    );
    expect(calls.find((c) => c.method === 'PUT')?.path).toBe(
      '/api/v1/admin/role-permissions/CHANNEL_SPEND_WORK',
    );
  });
});

const OPT = (over: Record<string, unknown> = {}) => ({
  id: 'f0000000-0000-4000-8000-000000000001',
  catalog: 'OPTION_C_VAT_INCLUSIVE',
  t1_eur_cents: 4900,
  t2_eur_cents: 7200,
  t3_eur_cents: 9500,
  effective_from: '2026-11-01T00:00:00+00:00',
  status: 'SCHEDULED',
  source: 'SEED',
  reason_code: 'CORRECTION',
  based_on_id: null,
  proposed_by_admin_id: null,
  proposed_at: '2026-11-01T00:00:00Z',
  decided_by_admin_id: null,
  decided_at: null,
  active: true,
  ...over,
});
const PROPOSAL = OPT({
  id: 'f0000000-0000-4000-8000-000000000002',
  t1_eur_cents: 5000,
  t2_eur_cents: 7300,
  t3_eur_cents: 9600,
  effective_from: '2026-12-20T09:00:00+00:00',
  status: 'PROPOSED',
  source: 'BACKOFFICE',
  proposed_by_admin_id: 'a0000000-0000-4000-8000-000000000009',
  active: false,
});
const VALID_OK = {
  ok: true,
  violations: [],
  worst_margin: { bps: 5421, floor_bps: 4850, basket: ['T1'], scenario: 'UA 20% (TIN set), initial' },
  delta_pct: { T1: 2, T2: 1, T3: 1 },
  approx_azn: { T1: 95, T2: 138, T3: 181 },
};

describe('pricing', () => {
  it('copies and instants match the contracts', () => {
    expect([...PRICE_REASON_CODES]).toEqual([...CONTRACT_PRICE_REASONS]);
    const at = instantOfUtcInput('2026-12-20T09:00');
    expect(at).toBe('2026-12-20T09:00:00.000Z');
    expect(PriceInstant.safeParse(at).success).toBe(true);
    expect(instantOfUtcInput('2026-12-20 09:00')).toBeNull();
    // a stored instant in any ISO form becomes the signed form the SQL hashes
    expect(signedInstant('2026-12-20T09:00:00+00:00')).toBe('2026-12-20T09:00:00.000Z');
    expect(PriceInstant.safeParse(signedInstant('2026-12-20T09:00:00+00:00')).success).toBe(true);
  });

  it('validates as you type (debounced, the server’s figures shown) and proposes only a clean list', async () => {
    let violations: string[] = ['MARGIN_FLOOR'];
    const calls = stubApi(
      { role: 'FINANCE_ANALYST', capabilities: ['PRICE_CATALOG_READ', 'PRICE_CATALOG_WORK'] },
      (path, method) => {
        if (path === '/api/v1/admin/pricing/catalogs')
          return Response.json({ current: [OPT()], scheduled: [], proposals: [] });
        if (path === '/api/v1/admin/pricing/history') return Response.json({ entries: [OPT()] });
        if (path.startsWith('/api/v1/admin/pricing/validate?'))
          return Response.json({ ...VALID_OK, ok: violations.length === 0, violations });
        if (method === 'POST')
          return Response.json({ id: 'x', status: 'PROPOSED', created: true }, { status: 201 });
        return undefined;
      },
    );
    mount('/m6/pricing');
    fireEvent.input(await screen.findByLabelText('T1 (EUR, WHOLE)'), { target: { value: '38' } });
    fireEvent.input(screen.getByLabelText('STARTS AT (UTC)'), { target: { value: '2026-12-20T09:00' } });
    fireEvent.change(screen.getByLabelText('REASON CODE'), { target: { value: 'MARKET_ADJUSTMENT' } });
    expect((await screen.findByTestId('price-violations', {}, { timeout: 2000 })).textContent).toContain(
      'margin floor',
    );
    const propose = screen.getByRole<HTMLButtonElement>('button', { name: 'Propose…' });
    expect(propose.disabled).toBe(true); // control: a list that breaks a rule cannot be proposed
    const asked = calls.filter((c) => c.path.startsWith('/api/v1/admin/pricing/validate?'));
    expect(asked).toHaveLength(1); // debounced: one ask for the paused input, not one per keystroke
    expect(asked[0]?.path).toBe(
      '/api/v1/admin/pricing/validate?catalog=OPTION_C_VAT_INCLUSIVE&t1_eur_cents=3800&t2_eur_cents=7200&t3_eur_cents=9500&effective_from=2026-12-20T09%3A00%3A00.000Z',
    );
    expect(screen.getByTestId('price-validation').textContent).toContain('54.21%');
    violations = [];
    fireEvent.input(screen.getByLabelText('T1 (EUR, WHOLE)'), { target: { value: '50' } });
    await screen.findByTestId('price-ok', {}, { timeout: 2000 });
    expect(screen.getByTestId('price-validation').textContent).toContain('≈95 ₼');
    fireEvent.click(screen.getByRole('button', { name: 'Propose…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Propose →' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const body = calls.find((c) => c.method === 'POST')?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      catalog: 'OPTION_C_VAT_INCLUSIVE',
      t1_eur_cents: 5000,
      t2_eur_cents: 7200,
      t3_eur_cents: 9500,
      effective_from: '2026-12-20T09:00:00.000Z',
      reason_code: 'MARKET_ADJUSTMENT',
    });
    expect(String(body['id'])).toMatch(/^[0-9a-f-]{36}$/);
    // Finance proposes and rejects; it never approves
    expect(screen.queryByRole('button', { name: 'Approve…' })).toBeNull();
  });

  it('approve signs the stored row (ms + Z instant); the server’s 24-hour own-proposal rule is shown in words', async () => {
    const calls = stubApi(
      {
        role: 'SUPER_ADMIN',
        capabilities: ['PRICE_CATALOG_READ', 'PRICE_CATALOG_WORK', 'PRICE_SET_APPROVE', 'PRICE_SET_CANCEL'],
      },
      (path, method) => {
        if (path === '/api/v1/admin/pricing/catalogs')
          return Response.json({ current: [OPT()], scheduled: [], proposals: [PROPOSAL] });
        if (path === '/api/v1/admin/pricing/history') return Response.json({ entries: [] });
        if (path.startsWith('/api/v1/admin/pricing/validate?')) return Response.json(VALID_OK);
        if (method === 'POST' && path.endsWith('/approve'))
          return Response.json(
            {
              code: 'STATE_CONFLICT',
              status: 409,
              title: 'x',
              detail: 'a proposal you made yourself takes effect at least 24 hours after its approval',
              // C-14: the stable code the server sends next to the sentence (the client switches on it)
              field_errors: [{ path: 'refusal', message: 'SELF_APPROVAL_TOO_SOON' }],
            },
            { status: 409 },
          );
        return undefined;
      },
    );
    mount('/m6/pricing');
    fireEvent.click(
      within(await screen.findByTestId('price-queue')).getByRole('button', { name: 'Approve…' }),
    );
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & approve/ }));
    expect(await screen.findByText(/Own proposal: 24-hour rule/)).toBeTruthy();
    const options = optionsOf(calls);
    expect(options?.action_type).toBe('PRICE_SET_APPROVE');
    expect(options?.payload).toEqual({
      id: PROPOSAL.id,
      t1_eur_cents: 5000,
      t2_eur_cents: 7300,
      t3_eur_cents: 9600,
      effective_from: '2026-12-20T09:00:00.000Z',
    });
    expect(STEP_UP_ACTIONS.PRICE_SET_APPROVE.payload.safeParse(options?.payload).success).toBe(true);
    expect((calls.find((c) => c.path.endsWith('/approve'))?.body as { payload: unknown }).payload).toEqual(
      options?.payload,
    );
  });

  it('a read-only role (Ops) sees the lists, no form and no decision (control)', async () => {
    stubApi({ role: 'OPS_MANAGER', capabilities: ['PRICE_CATALOG_READ'] }, (path) => {
      if (path === '/api/v1/admin/pricing/catalogs')
        return Response.json({ current: [OPT()], scheduled: [], proposals: [PROPOSAL] });
      if (path === '/api/v1/admin/pricing/history') return Response.json({ entries: [] });
      return undefined;
    });
    mount('/m6/pricing');
    expect(await screen.findByTestId('price-queue')).toBeTruthy();
    expect(screen.queryByLabelText('T1 (EUR, WHOLE)')).toBeNull();
    expect(screen.queryByRole('button', { name: /Approve…|Reject…|Withdraw…/ })).toBeNull();
  });
});
