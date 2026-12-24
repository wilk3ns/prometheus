// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { ApiProblemError, apiPath } from '@prometheus/api-client';
import { AdminApplicantOrdersResponse, STEP_UP_ACTIONS } from '@prometheus/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrdersTab } from '../src/modules/m3/orders';
import { resetCockpitState } from '../src/modules/state';
import { createQueryClient, routeTree } from '../src/router';
import { sessionState } from '../src/session';
import { opsMessage } from '../src/ui/problem';

/** ENG-T8 P14: the P13 contracts in the back-office (retry-now, the slow step-up, halted experiments, a student's orders, inbox categories). */

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args) as unknown,
  startRegistration: vi.fn(),
}));

const ME = 'a0000000-0000-4000-8000-000000000001';
type Call = { path: string; method: string; body: unknown };
type Answer = Response | Promise<Response> | undefined;

function stubApi(capabilities: string[], answer: (path: string, method: string) => Answer) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req =
        input instanceof Request ? input : new Request(new URL(String(input), 'http://localhost'), init);
      const url = new URL(req.url);
      const text = req.method === 'GET' ? '' : await req.clone().text();
      calls.push({
        path: url.pathname,
        method: req.method,
        body: text === '' ? undefined : JSON.parse(text),
      });
      if (url.pathname === '/api/v1/admin/me')
        return Response.json({ admin_id: ME, amr: ['webauthn'], role: 'SUPER_ADMIN', capabilities });
      if (url.pathname === '/api/v1/admin/step-up/options') return Response.json({ challenge: 'c' });
      return (await answer(url.pathname, req.method)) ?? problem(403, 'FORBIDDEN');
    }),
  );
  return calls;
}
const problem = (status: number, code: string, detail?: string) =>
  Response.json({ code, status, title: code, ...(detail === undefined ? {} : { detail }) }, { status });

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

beforeEach(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto['showModal'] ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto['close'] ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
  startAuthentication.mockResolvedValue({
    id: 'c',
    rawId: 'c',
    type: 'public-key',
    response: {},
    clientExtensionResults: {},
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetCockpitState();
  sessionState.value = 'unknown';
  startAuthentication.mockReset();
});

describe('settlement: retry now', () => {
  const OB = 'e0000000-0000-4000-8000-000000000001';
  const obligation = (over: Record<string, unknown> = {}) => ({
    id: OB,
    kind: 'REFUND',
    status: 'PENDING',
    order_id: null,
    amount_eur_cents: 4900,
    reason_code: 'CUSTOMER_REFUND',
    attempts: 6,
    ops_resolution: null,
    dispute_status: null,
    last_error: 'STRIPE_UNAVAILABLE',
    created_at: '2026-12-14T00:00:00Z',
    updated_at: '2026-12-14T00:00:00Z',
    ...over,
  });
  const open = (rows: readonly unknown[], post: () => Answer = () => undefined) => {
    const calls = stubApi(['REFUND_LEDGER_READ', 'SETTLEMENT_RESOLVE'], (path, method) =>
      method === 'GET' && path === '/api/v1/admin/settlement-obligations'
        ? Response.json({ scope: 'NEEDS_HUMAN', obligations: rows })
        : post(),
    );
    mount('/m6/settlement');
    return calls;
  };
  const sign = () => screen.findByRole('button', { name: /^Sign with passkey/ });

  it('signs the SETTLEMENT_RESOLVE payload on its own route, only with an OPS-n ticket', async () => {
    const calls = open([obligation()], () => Response.json({ obligation_id: OB, action: 'RETRY_NOW' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Retry now…/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review payload →' }));
    expect(screen.queryByTestId('signed-payload')).toBeNull(); // control: no ticket, nothing to sign
    fireEvent.input(screen.getByLabelText(/^TICKET REFERENCE/), { target: { value: 'ops-42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await sign());
    const path = apiPath`/api/v1/admin/settlement-obligations/${OB}/retry-now`;
    await waitFor(() => expect(calls.some((c) => c.path === path)).toBe(true));
    const sent = (calls.find((c) => c.path === path)?.body as { payload: unknown }).payload;
    expect(sent).toEqual({
      obligation_id: OB,
      action: 'RETRY_NOW',
      resolution: null,
      external_ref: null,
      note_code: 'RETRY_AFTER_CAUSE_FIXED',
      ticket_ref: 'OPS-42',
      payee_verified_same_as_payer: false,
    });
    expect(STEP_UP_ACTIONS.SETTLEMENT_RESOLVE.payload.safeParse(sent).success).toBe(true);
    expect(calls.find((c) => c.path === '/api/v1/admin/step-up/options')?.body).toEqual({
      action_type: 'SETTLEMENT_RESOLVE',
      payload: sent,
    });
  });

  it('is offered on an open, unclaimed obligation only, and never inside the resolve form', async () => {
    open([
      obligation(),
      obligation({ id: 'e0000000-0000-4000-8000-000000000002', ops_resolution: 'CLAIM_IN_PROGRESS' }),
      obligation({ id: 'e0000000-0000-4000-8000-000000000003', status: 'MANUAL_REQUIRED' }),
    ]);
    const table = within(await screen.findByTestId('settlement-table'));
    expect(table.getAllByRole('button', { name: /^Retry now…/ })).toHaveLength(1);
    fireEvent.click(table.getAllByRole('button', { name: /^Resolve…/ })[0] as HTMLElement);
    const actions = [...(await screen.findByLabelText<HTMLSelectElement>('ACTION')).options].map(
      (o) => o.value,
    );
    expect(actions).toEqual(['CLAIM', 'ABORT_CLAIM', 'SETTLE']);
  });

  it('a slow step-up shows its wait; the 403 at its end reads as "try again" and keeps the request', async () => {
    let answer: (r: Response) => void = () => undefined;
    const calls = open([obligation()], () => new Promise<Response>((resolve) => (answer = resolve)));
    fireEvent.click(await screen.findByRole('button', { name: /^Retry now…/ }));
    fireEvent.input(await screen.findByLabelText(/^TICKET REFERENCE/), { target: { value: 'OPS-7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await sign());
    const waiting = await screen.findByRole<HTMLButtonElement>('button', { name: 'Checking the signature…' });
    expect(waiting.disabled).toBe(true);
    const sent = () => calls.filter((c) => c.path.endsWith('/retry-now')).length;
    await waitFor(() => expect(sent()).toBe(1));
    answer(problem(403, 'STEP_UP_REQUIRED'));
    expect((await screen.findByTestId('forbidden')).textContent).toMatch(
      /try again\..*Nothing was changed.*sign again/,
    );
    expect(screen.queryByTestId('unknown-outcome')).toBeNull();
    expect(screen.getByTestId('signed-payload').textContent).toContain('OPS-7');
    fireEvent.click(await sign());
    await waitFor(() => expect(sent()).toBe(2));
    answer(problem(409, 'STATE_CONFLICT', 'NOT_IN_BACKOFF'));
    expect((await screen.findByTestId('problem')).textContent).toContain('Nothing to retry');
  });
});

describe('experiments', () => {
  it('a halted experiment says when, why and by which figures, and offers no change (control: a running one does)', async () => {
    const base = {
      slot_key: 'landing.hero_v2',
      variants: ['control', 'b'],
      traffic_pct: 10,
      created_at: '2026-12-01T00:00:00Z',
      started_at: '2026-12-02T00:00:00Z',
      stopped_at: null,
    };
    stubApi(['OBS_CORE_READ', 'EXPERIMENT_WORK'], (path) =>
      path === '/api/v1/admin/observatory/experiments'
        ? Response.json({
            experiments: [
              {
                ...base,
                experiment_key: 'exp_halted',
                status: 'HALTED',
                halted_at: '2026-12-20T08:15:00Z',
                halt_reason: 'ABANDONMENT',
                halt_stats: { variant: 'b', excess_points: 4.5 },
              },
              { ...base, experiment_key: 'exp_running', status: 'RUNNING' },
            ],
          })
        : undefined,
    );
    mount('/m8');
    const [halted, running] = await screen.findAllByTestId('exp-card');
    const note = within(halted as HTMLElement).getByTestId('exp-halt').textContent;
    expect(note).toContain('2026-12-20 08:15 UTC');
    expect(note).toContain('gave up in a variant');
    expect(note).toContain('excess points4.5');
    expect(within(halted as HTMLElement).queryByRole('button')).toBeNull();
    expect(within(running as HTMLElement).queryByTestId('exp-halt')).toBeNull();
    expect(within(running as HTMLElement).getByRole('button')).toBeTruthy();
  });
});

describe('refusals in words', () => {
  const said = (status: number, code: string, detail: string) =>
    opsMessage(new ApiProblemError({ status, code, detail, type: 'x', title: 'x' } as never));
  it('EXPERIMENT_HALTED and the Art. 9 document decisions are worded (control: an unknown token is only quoted)', () => {
    expect(said(409, 'STATE_CONFLICT', 'EXPERIMENT_HALTED')?.title).toBe('Halted automatically');
    expect(said(403, 'FORBIDDEN', 'ART9_BREAK_GLASS_REQUIRED')?.title).toBe('Open the document first');
    expect(said(403, 'FORBIDDEN', 'ART9_CONSENT_NOT_ACTIVE')?.title).toBe('No active consent');
    expect(said(409, 'STATE_CONFLICT', 'SOMETHING_NEW')).toMatchObject({ code: 'SOMETHING_NEW' });
  });
});

describe('a student’s orders', () => {
  const answer = {
    orders: [
      {
        id: 'b0000000-0000-4000-8000-000000000001',
        ref: 'PRM-7Q2K',
        status: 'PAID',
        created_at: '2026-12-10T10:00:00.000Z',
        paid_at: '2026-12-10T10:05:00.000Z',
        gross_cents: 23000,
        paid_cents: 23000,
        refundable_cents: 11500,
        items: [
          {
            id: 'b0000000-0000-4000-8000-000000000002',
            programme_name: 'BSc Computer Science',
            university_name: 'Warsaw University of Technology',
            status: 'PAID',
          },
        ],
        refunds: [
          {
            kind: 'MANUAL',
            status: 'SETTLED',
            amount_cents: 11500,
            created_at: '2026-12-11T10:00:00.000Z',
            settled_at: '2026-12-12T10:00:00.000Z',
          },
        ],
      },
    ],
  };
  const show = () =>
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <OrdersTab applicantId="s-1" />
      </QueryClientProvider>,
    );
  it('shows the server’s figures from the support read; none is said', async () => {
    expect(AdminApplicantOrdersResponse.safeParse(answer).success).toBe(true);
    const calls = stubApi([], () => Response.json(answer));
    show();
    const row = (await screen.findByTestId('applicant-orders')).textContent;
    expect(calls.map((c) => c.path)).toEqual(['/api/v1/admin/applicants/s-1/orders']);
    for (const text of ['PRM-7Q2K', '€230.00', '€115.00', 'Warsaw University of Technology', 'SETTLED'])
      expect(row).toContain(text);
    cleanup();
    stubApi([], () => Response.json({ orders: [] }));
    show();
    expect(await screen.findByTestId('applicant-orders-empty')).toBeTruthy();
  });
});

describe('inbox', () => {
  it('the two new categories say what they ask (control: another category keeps to its code)', async () => {
    const ticket = (n: number, category: string) => ({
      id: `d0000000-0000-4000-8000-00000000000${String(n)}`,
      priority: 'P1',
      category,
      status: 'OPEN',
      applicant_id: null,
      application_id: null,
      wiki_node_id: null,
      official_deadline_at: null,
      assignee_admin_id: null,
      summary: { orderId: 'o-1' },
      roll_count: 0,
      created_at: '2026-12-20T00:00:00Z',
      updated_at: '2026-12-20T00:00:00Z',
      resolved_at: null,
      resolution_note: null,
    });
    stubApi(['INBOX_READ'], (path) =>
      path === '/api/v1/admin/discrepancies'
        ? Response.json({
            tickets: [
              ticket(1, 'MINOR_CORRECTION_PAID_ORDER'),
              ticket(2, 'EXPERIMENT_HALTED'),
              ticket(3, 'CB_RED'),
            ],
          })
        : undefined,
    );
    mount('/m1');
    for (const [name, text] of [
      [/MINOR_CORRECTION_PAID_ORDER/, 'bought without a guardian'],
      [/EXPERIMENT_HALTED/, 'a halt is final'],
      [/CB_RED/, null],
    ] as const) {
      fireEvent.click(await screen.findByRole('button', { name }));
      if (text === null) await waitFor(() => expect(screen.queryByTestId('ticket-what')).toBeNull());
      else await waitFor(() => expect(screen.getByTestId('ticket-what').textContent).toContain(text));
    }
  });
});
