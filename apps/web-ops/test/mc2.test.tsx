// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { BREAKER_IDS, FlagKey, TicketNoteCode } from '@prometheus/contracts';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTE_CODE, deadlineCell, ticketMoves, ticketsPath, type Ticket } from '../src/modules/m1/data';
import {
  BREAKER_NAMES,
  canClear,
  canSetFlag,
  scopeOf,
  staffReasonError,
  type FlagRow,
} from '../src/modules/m2/data';
import { resetCockpitState } from '../src/modules/state';
import { createQueryClient, routeTree } from '../src/router';
import { sessionState } from '../src/session';
import { eur, parseEurToCents, parseUsdToMicros } from '../src/ui/format';

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args) as unknown,
  startRegistration: vi.fn(),
}));

const ME = 'a0000000-0000-4000-8000-000000000001';
const OTHER = 'a0000000-0000-4000-8000-000000000002';
const TICKET = 'b0000000-0000-4000-8000-000000000001';

const ticket = (over: Partial<Ticket> = {}): Ticket => ({
  id: TICKET,
  priority: 'P1',
  category: 'ROLE_PERMISSION_CHANGED',
  status: 'OPEN',
  applicant_id: null,
  application_id: null,
  wiki_node_id: null,
  official_deadline_at: null,
  assignee_admin_id: null,
  summary: { capability: 'PROMO_MINT' },
  roll_count: 0,
  created_at: '2026-12-14T09:00:00Z',
  updated_at: '2026-12-14T09:00:00Z',
  resolved_at: null,
  resolution_note: null,
  ...over,
});

describe('M1 model', () => {
  it('offers only the claim on OPEN (R6 N-6: the server closes a claimed ticket only), close to the assignee, nothing without INBOX_WORK', () => {
    expect(ticketMoves(ticket(), ME, true)).toEqual(['claim']);
    expect(ticketMoves(ticket({ status: 'IN_PROGRESS', assignee_admin_id: ME }), ME, true)).toEqual([
      'resolve',
      'dismiss',
    ]);
    // control: someone else's claimed ticket offers nothing (the server would refuse TICKET_HELD_BY_ANOTHER_ADMIN)
    expect(ticketMoves(ticket({ status: 'IN_PROGRESS', assignee_admin_id: OTHER }), ME, true)).toEqual([]);
    expect(ticketMoves(ticket({ status: 'RESOLVED' }), ME, true)).toEqual([]);
    expect(ticketMoves(ticket(), ME, false)).toEqual([]);
  });

  it('the note-code rule is the contract TicketNoteCode', () => {
    for (const c of ['DOC_REUPLOADED', 'ABC', 'X'.repeat(64), 'ab', 'DOC REUPLOADED', '1ABC', 'X'.repeat(65)])
      expect(NOTE_CODE.test(c)).toBe(TicketNoteCode.safeParse(c).success);
  });

  it('deadline tones follow docs/08 (<72 h critical)', () => {
    expect(deadlineCell(null)).toEqual({ text: '—', tone: 'neutral' });
    expect(deadlineCell(-2)).toEqual({ text: '2d PAST', tone: 'crimson' });
    expect(deadlineCell(2).tone).toBe('crimson');
    expect(deadlineCell(3).tone).toBe('amber');
    expect(deadlineCell(14).tone).toBe('neutral');
  });

  it('list paths carry only the filters that are on', () => {
    expect(ticketsPath('ACTIVE', 'ALL')).toBe('/api/v1/admin/discrepancies?limit=100');
    expect(ticketsPath('RESOLVED', 'P0')).toBe(
      '/api/v1/admin/discrepancies?limit=100&status=RESOLVED&priority=P0',
    );
  });
});

describe('M2 model', () => {
  it('reads the projection from the answer, never from the role', () => {
    expect(scopeOf({ window_days: 7, subsystems: [], daily_cost_usd: [] })).toBe('FULL');
    expect(scopeOf({ window_days: 7, subsystems: [{ subsystem: 'X', status: 'GREEN' }] })).toBe(
      'STATUS_ONLY',
    );
    expect(
      scopeOf({ window_days: 7, subsystems: [{ subsystem: 'WIKI_BASELINE', calls: 1, outcomes: {} }] }),
    ).toBe('WIKI_METRICS');
  });

  it('a breaker is cleared only when not GREEN and only with BREAKER_CLEAR; a flag only with its own action', () => {
    const can = new Set(['BREAKER_CLEAR', 'FLAG_SET']);
    expect(canClear({ breaker_id: 'CB-01', state: 'RED' }, can)).toBe(true);
    expect(canClear({ breaker_id: 'CB-01', state: 'GREEN' }, can)).toBe(false);
    expect(canClear({ breaker_id: 'CB-01', state: 'RED' }, new Set())).toBe(false);
    // a STATUS_ONLY row carries no state at all
    expect(canClear({ breaker_id: 'CB-01', status: 'DOWN' }, can)).toBe(false);
    const flag = (step: FlagRow['step_up_action']): FlagRow => ({
      flag_key: 'x_y',
      enabled: false,
      source: 'DEFAULT',
      reason: null,
      updated_at: '2026-12-14T00:00:00Z',
      step_up_action: step,
    });
    expect(canSetFlag(flag('FLAG_SET'), can)).toBe(true);
    expect(canSetFlag(flag('CRAWLER_PAUSE_SET'), can)).toBe(false);
  });

  it('names every contract breaker and applies the StaffReason rule', () => {
    expect(Object.keys(BREAKER_NAMES)).toEqual([...BREAKER_IDS]);
    expect(staffReasonError('ab')).not.toBeNull();
    expect(staffReasonError('ok!')).toBeNull();
    expect(staffReasonError('line\nbreak')).not.toBeNull();
    expect(FlagKey.safeParse('crawler.paused').success).toBe(true);
  });
});

describe('input parsers and display (no client money maths)', () => {
  it('turns typed euros and dollars into integer units digit by digit, refusing anything else', () => {
    expect(parseEurToCents('12')).toBe(1200);
    expect(parseEurToCents('12.5')).toBe(1250);
    expect(parseEurToCents('0.07')).toBe(7);
    for (const bad of ['', '-1', '1e3', '12.345', '12,50', ' . '] as const)
      expect(parseEurToCents(bad)).toBeNull();
    expect(parseUsdToMicros('75.123456')).toBe(75_123_456);
    expect(parseUsdToMicros('75.1234567')).toBeNull();
    expect(eur(4900)).toBe('€49.00');
  });
});

// ---- through the router, the network stubbed at fetch, WebAuthn at the browser library -------------------------------------------------
type Answer = (path: string, method: string, body: unknown) => Response | undefined;

function stubApi(me: { role: string; capabilities: string[] }, answer: Answer) {
  const calls: { path: string; method: string; body: unknown; key: string | null }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req =
      input instanceof Request ? input : new Request(new URL(String(input), 'http://localhost'), init);
    const url = new URL(req.url);
    const text = req.method === 'GET' ? '' : await req.clone().text();
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    calls.push({
      path: url.pathname + url.search,
      method: req.method,
      body,
      key: req.headers.get('idempotency-key'),
    });
    if (url.pathname === '/api/v1/admin/me') return Response.json({ admin_id: ME, amr: ['webauthn'], ...me });
    return (
      answer(url.pathname + url.search, req.method, body) ??
      new Response('{"code":"FORBIDDEN","status":403}', { status: 403 })
    );
  });
  vi.stubGlobal('fetch', fetchMock);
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

beforeEach(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto['showModal'] ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto['close'] ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetCockpitState();
  sessionState.value = 'unknown';
  startAuthentication.mockReset();
});

const OVERVIEW = {
  open_by_priority: { P0: 0, P1: 1, P2: 0 },
  in_progress: 0,
  past_deadline: 0,
  oldest_open_age_seconds: 120,
};

describe('M1 through the router', () => {
  it('lists the inbox, claims with an Idempotency-Key and no body fields, and refreshes from the server', async () => {
    let state: Ticket = ticket();
    const calls = stubApi(
      { role: 'OPS_MANAGER', capabilities: ['INBOX_READ', 'INBOX_WORK'] },
      (path, method) => {
        if (path === '/api/v1/admin/overview') return Response.json(OVERVIEW);
        if (path.startsWith('/api/v1/admin/discrepancies?')) return Response.json({ tickets: [state] });
        if (method === 'POST' && path.endsWith('/claim')) {
          state = ticket({ status: 'IN_PROGRESS', assignee_admin_id: ME });
          return Response.json({ ticket_id: TICKET, status: 'IN_PROGRESS' });
        }
        return undefined;
      },
    );
    mount('/');
    const table = await screen.findByTestId('inbox-table');
    expect(table.textContent).toContain('ROLE_PERMISSION_CHANGED');
    fireEvent.click(within(table).getByRole('button', { name: /Open ticket/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Claim' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Claim ticket →' }));
    await waitFor(() => expect(screen.getByTestId('inbox-table').textContent).toContain('You'));
    const claim = calls.find((c) => c.method === 'POST');
    expect(claim?.path).toBe('/api/v1/admin/discrepancies/b0000000-0000-4000-8000-000000000001/claim');
    expect(claim?.body).toEqual({});
    expect(claim?.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('resolve needs a valid note code before it can be sent (control: a valid code sends it)', async () => {
    const calls = stubApi(
      { role: 'OPS_MANAGER', capabilities: ['INBOX_READ', 'INBOX_WORK'] },
      (path, method) => {
        if (path === '/api/v1/admin/overview') return Response.json(OVERVIEW);
        if (path.startsWith('/api/v1/admin/discrepancies?'))
          return Response.json({ tickets: [ticket({ status: 'IN_PROGRESS', assignee_admin_id: ME })] });
        if (method === 'POST') return Response.json({ ticket_id: TICKET, status: 'RESOLVED' });
        return undefined;
      },
    );
    mount('/m1');
    fireEvent.click(
      within(await screen.findByTestId('inbox-table')).getByRole('button', { name: /Open ticket/ }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Resolve…' }));
    const commit = await screen.findByRole<HTMLButtonElement>('button', { name: 'Resolve ticket →' });
    fireEvent.input(screen.getByLabelText(/NOTE CODE/), { target: { value: 'not a code' } });
    expect(commit.disabled).toBe(true);
    fireEvent.input(screen.getByLabelText(/NOTE CODE/), { target: { value: 'doc_reuploaded' } });
    expect(commit.disabled).toBe(false);
    fireEvent.click(commit);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ note_code: 'DOC_REUPLOADED' });
  });

  it('a held ticket is answered in the back-office words, not the server text', async () => {
    stubApi({ role: 'OPS_MANAGER', capabilities: ['INBOX_READ', 'INBOX_WORK'] }, (path, method) => {
      if (path === '/api/v1/admin/overview') return Response.json(OVERVIEW);
      if (path.startsWith('/api/v1/admin/discrepancies?')) return Response.json({ tickets: [ticket()] });
      if (method === 'POST')
        return Response.json(
          {
            code: 'STATE_CONFLICT',
            status: 409,
            title: 'State conflict',
            detail: 'TICKET_HELD_BY_ANOTHER_ADMIN',
          },
          { status: 409 },
        );
      return undefined;
    });
    mount('/m1');
    fireEvent.click(
      within(await screen.findByTestId('inbox-table')).getByRole('button', { name: /Open ticket/ }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Claim' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Claim ticket →' }));
    expect(await screen.findByText(/Held by another operator/)).toBeTruthy();
  });

  it('a role without INBOX_WORK reads the ticket but is offered no move', async () => {
    stubApi({ role: 'STUDENT_SUPPORT', capabilities: ['INBOX_READ'] }, (path) => {
      if (path === '/api/v1/admin/overview') return Response.json(OVERVIEW);
      if (path.startsWith('/api/v1/admin/discrepancies?')) return Response.json({ tickets: [ticket()] });
      return undefined;
    });
    mount('/m1');
    fireEvent.click(
      within(await screen.findByTestId('inbox-table')).getByRole('button', { name: /Open ticket/ }),
    );
    expect(await screen.findByText('READ-ONLY FOR YOUR ROLE')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Claim' })).toBeNull();
  });
});

describe('M2 through the router', () => {
  const TELEMETRY_FULL = {
    window_days: 7,
    subsystems: [{ subsystem: 'VOICE_INTAKE', calls: 10, cost_usd: 1.5, outcomes: { OK: 9, ERROR: 1 } }],
    daily_cost_usd: [{ day: '2026-12-14', cost_usd: 1.5 }],
  };
  const FLAG: FlagRow = {
    flag_key: 'doc_rejection_alert_threshold_enabled',
    enabled: false,
    source: 'DEFAULT',
    reason: null,
    updated_at: '2026-12-14T00:00:00Z',
    step_up_action: 'FLAG_SET',
  };

  it('a flag change is the FLAG_SET step-up: the signed payload is the PATCH payload', async () => {
    startAuthentication.mockResolvedValue({
      id: 'c',
      rawId: 'c',
      type: 'public-key',
      response: {},
      clientExtensionResults: {},
    });
    const calls = stubApi(
      { role: 'SUPER_ADMIN', capabilities: ['TELEMETRY_READ', 'FLAG_SET', 'BREAKER_CLEAR'] },
      (path, method) => {
        if (path === '/api/v1/admin/telemetry/ai') return Response.json(TELEMETRY_FULL);
        if (path === '/api/v1/admin/breakers')
          return Response.json({ breakers: [{ breaker_id: 'CB-01', state: 'GREEN', metrics: {} }] });
        if (path === '/api/v1/admin/flags') return Response.json({ flags: [FLAG] });
        if (path === '/api/v1/admin/step-up/options') return Response.json({ challenge: 'c' });
        if (method === 'PATCH')
          return Response.json({ flag_key: FLAG.flag_key, enabled: true, changed: true });
        return undefined;
      },
    );
    mount('/m2');
    // control: a GREEN breaker offers no Clear
    expect(
      within(await screen.findByTestId('breaker-table')).queryByRole('button', { name: /^Clear…/ }),
    ).toBeNull();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Turn on… doc_rejection_alert_threshold_enabled' }),
    );
    fireEvent.input(screen.getByLabelText(/MANDATORY AUDIT REASON/), {
      target: { value: 'launch threshold' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & turn on/ }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const options = calls.find((c) => c.path === '/api/v1/admin/step-up/options')?.body as {
      action_type: string;
      payload: unknown;
    };
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(options.action_type).toBe('FLAG_SET');
    expect((patch?.body as { payload: unknown }).payload).toEqual(options.payload);
    expect(options.payload).toEqual({ flag_key: FLAG.flag_key, enabled: true, reason: 'launch threshold' });
    expect(patch?.path).toBe('/api/v1/admin/flags/doc_rejection_alert_threshold_enabled');
  });

  it('a STATUS_ONLY role reads status words, no cost, no flag and no Clear', async () => {
    stubApi({ role: 'STUDENT_SUPPORT', capabilities: ['TELEMETRY_READ'] }, (path) => {
      if (path === '/api/v1/admin/telemetry/ai')
        return Response.json({
          window_days: 7,
          subsystems: [{ subsystem: 'VOICE_INTAKE', status: 'DEGRADED' }],
        });
      if (path === '/api/v1/admin/breakers')
        return Response.json({ breakers: [{ breaker_id: 'CB-01', status: 'DOWN' }], flags: [] });
      if (path === '/api/v1/admin/flags') return Response.json({ flags: [] });
      return undefined;
    });
    mount('/m2');
    expect((await screen.findByTestId('subsystem-table')).textContent).toContain('DEGRADED');
    expect(await screen.findByTestId('cost-restricted')).toBeTruthy();
    expect(await screen.findByTestId('flags-empty')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Clear…/ })).toBeNull();
  });
});
