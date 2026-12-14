import {
  MANUAL_REFUND_MAX_CENTS as CONTRACT_MAX,
  MANUAL_REFUND_REASON_CODES as CONTRACT_CODES,
} from '@prometheus/contracts';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { firstArea, visibleAreas } from '../src/modules/m6/areas';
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
