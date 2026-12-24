// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import {
  CAMPAIGN_PROPOSABLE_LABEL_KEYS,
  CAMPAIGN_REFUSALS,
  CAMPAIGN_VIOLATIONS,
  CAMPAIGN_WARNINGS,
  AdminCampaignsResponse,
  CampaignProposalInput,
  CampaignReasonCode,
  CampaignValidateInput,
  STEP_UP_ACTIONS,
  type AdminCampaign,
  type StepUpActionName,
} from '@prometheus/contracts';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BY_CAMPAIGN_CODE,
  CAMPAIGN_LABELS,
  CAMPAIGN_REASONS,
  CAMPAIGN_VIOLATION_TEXT,
  CAMPAIGN_WARNING_TEXT,
} from '../src/modules/m6/campaigns-data';
import { resetCockpitState } from '../src/modules/state';
import { createQueryClient, routeTree } from '../src/router';
import { sessionState } from '../src/session';
import { MARGIN_FLOOR_MESSAGE } from '../src/ui/problem';

/** ENG-T8 P12: the Campaigns sub-area of Module 6 (roles, figures, validation, proposals, step-ups, refusals). */

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args) as unknown,
  startRegistration: vi.fn(),
}));

const ME = 'a0000000-0000-4000-8000-000000000001';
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

const OTHER = 'a0000000-0000-4000-8000-000000000002';
const LIST = '/api/v1/admin/pricing/campaigns';
const FINANCE = ['CAMPAIGN_READ', 'CAMPAIGN_PROPOSE', 'CAMPAIGN_WITHDRAW'];
const SUPER = [...FINANCE, 'CAMPAIGN_REJECT', 'CAMPAIGN_APPROVE', 'CAMPAIGN_CANCEL', 'CAMPAIGN_END'];
const id = (n: number) => `c0000000-0000-4000-8000-00000000000${String(n)}`;

const campaign = (over: Partial<AdminCampaign>): AdminCampaign => ({
  id: id(1),
  code: 'FOUNDING_BETA',
  label_key: 'campaign.founding_beta',
  catalog: 'BETA_PRE_VAT',
  percent: 30,
  starts_at: '2026-01-01T00:00:00.000Z',
  ends_at: null,
  seat_cap: 50,
  seats_taken: 12,
  status: 'SCHEDULED',
  phase: 'ACTIVE',
  source: 'SEED',
  reason_code: 'LAUNCH',
  proposed_by_admin_id: null,
  proposed_at: '2026-01-01T00:00:00.000Z',
  decided_by_admin_id: null,
  decided_at: null,
  closed_at: null,
  closed_by_admin_id: null,
  warnings: [],
  ...over,
});
const RUNNING = campaign({});
const PROPOSED = campaign({
  id: id(2),
  code: 'SPRING_PUSH',
  catalog: 'OPTION_C_VAT_INCLUSIVE',
  percent: 10,
  starts_at: '2027-03-01T00:00:00.000Z',
  ends_at: '2027-03-15T00:00:00.000Z',
  seat_cap: null,
  seats_taken: 0,
  status: 'PROPOSED',
  phase: 'PENDING_APPROVAL',
  source: 'BACKOFFICE',
  reason_code: 'DEADLINE_PUSH',
  proposed_by_admin_id: OTHER,
  warnings: ['PCT_OUTSIDE_15_50', 'WORSE_THAN_BUNDLE'],
});
const MINE = { ...PROPOSED, id: id(3), code: 'MY_PUSH', proposed_by_admin_id: ME, warnings: [] };
const UPCOMING = {
  ...MINE,
  id: id(4),
  code: 'NEXT_PUSH',
  status: 'SCHEDULED' as const,
  phase: 'UPCOMING' as const,
};
const PAST = {
  ...MINE,
  id: id(5),
  code: 'OLD_PUSH',
  status: 'REJECTED' as const,
  phase: 'CLOSED' as const,
  decided_by_admin_id: OTHER,
  decided_at: '2026-12-01T00:00:00.000Z',
};
const ALL = [RUNNING, PROPOSED, MINE, UPCOMING, PAST];
const refused = (status: number, code: string, refusal?: string, path = 'refusal') =>
  Response.json(
    {
      code,
      status,
      title: code,
      detail: 'server words that are never shown',
      ...(refusal === undefined ? {} : { field_errors: [{ path, message: refusal }] }),
    },
    { status },
  );
const OK_CHECK = {
  violations: [],
  warnings: [],
  worst_margin: { bps: 4100, floor_bps: 3500, basket: ['T1', 'T1'], scenario: 'OSS_27' },
};

function open(
  role: string,
  capabilities: string[],
  post: (path: string) => Response | 'NETWORK' | undefined = () => undefined,
  campaigns: readonly unknown[] = ALL,
) {
  const calls = stubApi({ role, capabilities }, (path, method) =>
    path === LIST && method === 'GET' ? Response.json({ campaigns }) : post(path),
  );
  mount('/m6/campaigns');
  return calls;
}
const listReads = (calls: Call[]) => calls.filter((c) => c.path === LIST && c.method === 'GET').length;
const buttons = () =>
  screen.queryAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);

async function fillProposal() {
  await screen.findByText('Propose a Campaign');
  fireEvent.input(screen.getByLabelText(/^CODE/), { target: { value: 'may_push' } });
  fireEvent.change(screen.getByLabelText(/^LABEL/), { target: { value: 'campaign.sale' } });
  fireEvent.input(screen.getByLabelText(/^DISCOUNT/), { target: { value: '20' } });
  fireEvent.input(screen.getByLabelText(/^STARTS AT/), { target: { value: '2027-05-01T09:00' } });
  fireEvent.input(screen.getByLabelText(/^ENDS AT/), { target: { value: '2027-05-20T09:00' } });
  fireEvent.change(screen.getByLabelText('REASON CODE'), { target: { value: 'DEADLINE_PUSH' } });
}
const proposeButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Propose campaign…' });

describe('the mirrors of the contract', () => {
  it('labels, reasons, violations, warnings and refusals are exactly the contract’s', () => {
    expect([...CAMPAIGN_LABELS]).toEqual([...CAMPAIGN_PROPOSABLE_LABEL_KEYS]);
    expect([...CAMPAIGN_REASONS]).toEqual(CampaignReasonCode.options);
    expect(Object.keys(CAMPAIGN_VIOLATION_TEXT).sort()).toEqual([...CAMPAIGN_VIOLATIONS].sort());
    expect(Object.keys(CAMPAIGN_WARNING_TEXT).sort()).toEqual([...CAMPAIGN_WARNINGS].sort());
    expect(Object.keys(BY_CAMPAIGN_CODE).sort()).toEqual([...CAMPAIGN_REFUSALS].sort());
  });
  it('the server answers each of those refusal codes and no other', () => {
    const source = readFileSync(
      join(import.meta.dirname, '../../core/src/modules/admin/app/campaign-services.ts'),
      'utf8',
    );
    const block = /const REFUSAL_STATUS[^{]*\{([\s\S]*?)\n\};/.exec(source)?.[1] ?? '';
    const codes = [...block.matchAll(/^\s{2}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]).sort();
    expect(codes).toEqual(Object.keys(BY_CAMPAIGN_CODE).sort());
  });
  it('the fixture is an answer the contract accepts', () => {
    expect(AdminCampaignsResponse.safeParse({ campaigns: ALL }).success).toBe(true);
  });
});

describe('who sees what', () => {
  it('OPS_MANAGER reads everything and is offered nothing', async () => {
    open('OPS_MANAGER', ['CAMPAIGN_READ']);
    const now = await screen.findByTestId('campaign-current');
    expect(now.textContent).toContain('12 / 50');
    expect(now.textContent).toContain('30%');
    expect(now.textContent).toContain('No end date');
    expect(screen.queryByText('Propose a Campaign')).toBeNull();
    expect(buttons().filter((b) => /Approve|Reject|Withdraw|Cancel|End now|Propose/.test(b ?? ''))).toEqual(
      [],
    );
    expect(screen.getByTestId('campaign-history').textContent).toContain('REJECTED');
  });
  it('FINANCE_ANALYST proposes, and withdraws only their own proposal', async () => {
    open('FINANCE_ANALYST', FINANCE);
    await screen.findByText('Propose a Campaign');
    expect(buttons()).toContain('Withdraw… MY_PUSH');
    expect(buttons()).not.toContain('Withdraw… SPRING_PUSH');
    expect(buttons().filter((b) => /Approve|Reject|Cancel…|End now/.test(b ?? ''))).toEqual([]);
  });
  it('SUPER_ADMIN is offered the four decisions, each only in its phase; the stored warnings are shown', async () => {
    open('SUPER_ADMIN', SUPER);
    await screen.findByTestId('campaign-queue');
    expect(buttons()).toEqual(
      expect.arrayContaining([
        'End now… FOUNDING_BETA',
        'Approve… SPRING_PUSH',
        'Reject… SPRING_PUSH',
        'Cancel… NEXT_PUSH',
      ]),
    );
    expect(buttons()).not.toContain('Approve… NEXT_PUSH');
    expect(buttons()).not.toContain('Cancel… SPRING_PUSH');
    expect(screen.getByTestId('campaign-queue').textContent).toContain(
      CAMPAIGN_WARNING_TEXT.WORSE_THAN_BUNDLE,
    );
  });
  it('without CAMPAIGN_READ the tab is not offered and the address is refused in words', async () => {
    const calls = open('WIKI_EDITOR', ['REFUND_LEDGER_READ']);
    expect(await screen.findByText('This sub-area is not part of your role.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Campaigns' })).toBeNull();
    expect(listReads(calls)).toBe(0);
  });
});

describe('figures', () => {
  it('the history shows the end that happened: closed_at when ended or cancelled, else the planned end', async () => {
    const closed = { closed_at: '2027-03-05T10:00:00.000Z', closed_by_admin_id: OTHER };
    open('OPS_MANAGER', ['CAMPAIGN_READ'], undefined, [
      { ...PROPOSED, id: id(6), code: 'STOPPED', status: 'ENDED', phase: 'ENDED', ...closed },
      { ...PROPOSED, id: id(7), code: 'CALLED_OFF', status: 'CANCELLED', phase: 'CLOSED', ...closed },
      { ...PROPOSED, id: id(8), code: 'RAN_OUT', status: 'SCHEDULED', phase: 'ENDED' },
    ]);
    const table = await screen.findByTestId('campaign-history');
    const cell = (n: number) => table.querySelector(`[data-campaign="${id(n)}"]`)?.textContent ?? '';
    expect(cell(6)).toMatch(/ended: 2027-03-05 10:00.*a0000000/);
    expect(cell(6)).toMatch(/planned end: 2027-03-15 00:00/);
    expect(cell(7)).toMatch(/cancelled: 2027-03-05 10:00/);
    expect(cell(8)).toMatch(/ended: 2027-03-15 00:00/);
    expect(cell(8)).not.toContain('planned end');
  });
  it('a figure the answer does not carry is "not measured", never a zero (control: a real 0 is 0)', async () => {
    const { seats_taken: _gone, ...without } = RUNNING;
    open('OPS_MANAGER', ['CAMPAIGN_READ'], undefined, [without, { ...PAST, seat_cap: 20 }]);
    expect((await screen.findByTestId('campaign-current')).textContent).toContain('not measured / 50');
    expect(screen.getByTestId('campaign-history').textContent).toContain('0 / 20');
  });
  it('nothing yet: each list says so', async () => {
    open('OPS_MANAGER', ['CAMPAIGN_READ'], undefined, []);
    for (const t of ['campaign-none', 'campaign-queue-empty', 'campaign-history-empty'])
      expect(await screen.findByTestId(t)).toBeTruthy();
  });
  it('a failed read is said, with a retry', async () => {
    stubApi({ role: 'OPS_MANAGER', capabilities: ['CAMPAIGN_READ'] }, () => refused(500, 'INTERNAL'));
    mount('/m6/campaigns');
    expect(await screen.findByTestId('problem', {}, { timeout: 8000 })).toBeTruthy();
  }, 10_000);
});

describe('the proposal form', () => {
  it('validates with the contract’s body, shows margin and warnings, then proposes exactly the checked terms', async () => {
    const calls = open('FINANCE_ANALYST', FINANCE, (path) => {
      if (path.endsWith('/validate')) return Response.json({ ...OK_CHECK, warnings: ['WORSE_THAN_BUNDLE'] });
      if (path.endsWith('/proposals'))
        return Response.json({ id: 'x', status: 'PROPOSED', created: true }, { status: 201 });
      return undefined;
    });
    await fillProposal();
    expect(proposeButton().disabled).toBe(true); // not checked yet
    expect((await screen.findByTestId('campaign-margin')).textContent).toContain('41.00%');
    expect(screen.getByTestId('campaign-warnings').textContent).toContain('bundle discount');
    expect(proposeButton().disabled).toBe(false); // a warning never blocks
    const asked = calls.find((c) => c.path.endsWith('/validate'))?.body;
    expect(CampaignValidateInput.parse(asked)).toEqual({
      catalog: 'OPTION_C_VAT_INCLUSIVE',
      percent: 20,
      starts_at: '2027-05-01T09:00:00.000Z',
      ends_at: '2027-05-20T09:00:00.000Z',
      seat_cap: null,
    });
    fireEvent.click(proposeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Propose →' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/proposals'))).toBe(true));
    const sent = calls.find((c) => c.path.endsWith('/proposals'));
    expect(CampaignProposalInput.parse(sent?.body)).toMatchObject({
      ...(asked as object),
      code: 'MAY_PUSH',
      label_key: 'campaign.sale',
      reason_code: 'DEADLINE_PUSH',
    });
    expect(sent?.key).toBeTruthy();
    await waitFor(() => expect(listReads(calls)).toBe(2));
  });

  it('violations block; the margin that was not proven is "not measured"', async () => {
    open('FINANCE_ANALYST', FINANCE, (path) =>
      path.endsWith('/validate')
        ? Response.json({ violations: ['OVERLAP', 'WINDOW_ORDER'], warnings: [], worst_margin: null })
        : undefined,
    );
    await fillProposal();
    const list = await screen.findByTestId('campaign-violations');
    expect(list.textContent).toContain(CAMPAIGN_VIOLATION_TEXT.OVERLAP);
    expect(list.textContent).toContain(CAMPAIGN_VIOLATION_TEXT.WINDOW_ORDER);
    expect(screen.getByTestId('campaign-margin').textContent).toContain('not measured');
    expect(proposeButton().disabled).toBe(true);
  });

  it('a malformed cap or code is said at its field and nothing is asked', async () => {
    const calls = open('FINANCE_ANALYST', FINANCE, () => Response.json(OK_CHECK));
    await screen.findByText('Propose a Campaign');
    fireEvent.input(screen.getByLabelText(/^CODE/), { target: { value: '1x' } });
    fireEvent.input(screen.getByLabelText(/^SEAT CAP/), { target: { value: '0' } });
    fireEvent.input(screen.getByLabelText(/^DISCOUNT/), { target: { value: '20' } });
    fireEvent.input(screen.getByLabelText(/^STARTS AT/), { target: { value: '2027-05-01T09:00' } });
    expect(screen.getByLabelText(/^CODE/).getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(/A whole number from 1 to 100,000/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 500));
    expect(calls.some((c) => c.path.endsWith('/validate'))).toBe(false);
  });

  it('the Founding Beta is not offered; its refusal on the propose route (422 violation) is worded', async () => {
    open('FINANCE_ANALYST', FINANCE, (path) =>
      path.endsWith('/validate')
        ? Response.json(OK_CHECK)
        : refused(422, 'VALIDATION_FAILED', 'BETA_TERMS_FIXED', 'violations'),
    );
    await fillProposal();
    expect(
      [...screen.getByLabelText<HTMLSelectElement>(/^LABEL/).options].map((o) => o.value).filter(Boolean),
    ).toEqual(['campaign.sale']);
    await screen.findByTestId('campaign-ok');
    fireEvent.click(proposeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Propose →' }));
    expect((await screen.findByTestId('problem')).textContent).toContain(
      CAMPAIGN_VIOLATION_TEXT.BETA_TERMS_FIXED,
    );
  });
});

describe('the decisions', () => {
  const PAYLOADS: readonly [string, StepUpActionName, string, unknown][] = [
    [
      'Approve… SPRING_PUSH',
      'CAMPAIGN_APPROVE',
      `${LIST}/${id(2)}/approve`,
      {
        id: id(2),
        code: 'SPRING_PUSH',
        percent: 10,
        starts_at: '2027-03-01T00:00:00.000Z',
        ends_at: '2027-03-15T00:00:00.000Z',
        seat_cap: null,
      },
    ],
    ['Reject… SPRING_PUSH', 'CAMPAIGN_REJECT', `${LIST}/${id(2)}/reject`, { id: id(2) }],
    ['Cancel… NEXT_PUSH', 'CAMPAIGN_CANCEL', `${LIST}/${id(4)}/cancel`, { id: id(4) }],
    ['End now… FOUNDING_BETA', 'CAMPAIGN_END', `${LIST}/${id(1)}/end`, { id: id(1) }],
  ];
  for (const [button, action, path, payload] of PAYLOADS)
    it(`${action} signs and sends exactly the contract payload, then reads the list again`, async () => {
      const calls = open('SUPER_ADMIN', SUPER, (p) =>
        p === path ? Response.json({ id: 'x', status: 'DONE' }) : undefined,
      );
      fireEvent.click(await screen.findByRole('button', { name: button }));
      const shown = await screen.findByTestId('signed-payload');
      expect([...shown.querySelectorAll('dt')].map((d) => d.textContent).sort()).toEqual(
        Object.keys(payload as object).sort(),
      );
      fireEvent.click(screen.getByRole('button', { name: /^Sign with passkey/ }));
      await waitFor(() => expect(calls.some((c) => c.path === path)).toBe(true));
      expect(options(calls)).toEqual([{ action_type: action, payload }]);
      expect(STEP_UP_ACTIONS[action].payload.parse(payload)).toEqual(payload);
      expect((calls.find((c) => c.path === path)?.body as { payload: unknown }).payload).toEqual(payload);
      await waitFor(() => expect(listReads(calls)).toBe(2));
    });

  it('withdraw sends an empty body, without a passkey', async () => {
    const path = `${LIST}/${id(3)}/withdraw`;
    const calls = open('FINANCE_ANALYST', FINANCE, () => Response.json({ id: id(3), status: 'WITHDRAWN' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw… MY_PUSH' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw →' }));
    await waitFor(() => expect(calls.find((c) => c.path === path)?.body).toEqual({}));
    expect(options(calls)).toEqual([]);
  });

  const STATUS = {
    ID_CONFLICT: [409, 'DUPLICATE_REQUEST'],
    STATE: [409, 'STATE_CONFLICT'],
    ROLE: [403, 'FORBIDDEN'],
    SELF_APPROVAL_TOO_SOON: [409, 'STATE_CONFLICT'],
    EFFECTIVE_TOO_SOON: [422, 'VALIDATION_FAILED'],
    OVERLAP: [409, 'STATE_CONFLICT'],
    MARGIN_FLOOR: [422, 'MARGIN_FLOOR_BREACH'],
    BETA_TERMS_FIXED: [409, 'STATE_CONFLICT'],
    NOT_FOUND: [404, 'NOT_FOUND'],
  } as const;
  for (const refusal of CAMPAIGN_REFUSALS)
    it(`${refusal}: its own words, never the server’s sentence`, async () => {
      const [status, code] = STATUS[refusal];
      const calls = open('SUPER_ADMIN', SUPER, (p) =>
        p.endsWith('/approve') ? refused(status, code, refusal) : undefined,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Approve… SPRING_PUSH' }));
      fireEvent.click(await screen.findByRole('button', { name: /^Sign with passkey/ }));
      expect(await screen.findByText(`${BY_CAMPAIGN_CODE[refusal].title}.`)).toBeTruthy();
      expect(document.body.textContent).toContain(BY_CAMPAIGN_CODE[refusal].body);
      expect(document.body.textContent).not.toContain('server words');
      // a refusal that says the row is stale reads the list again; the dialog stays
      if (status === 409 || status === 404) await waitFor(() => expect(listReads(calls)).toBe(2));
      expect(screen.getByTestId('signed-payload')).toBeTruthy();
    });

  it('a 404 without a refusal entry (a malformed id) is still "no such campaign"', async () => {
    open('SUPER_ADMIN', SUPER, (p) => (p.endsWith('/end') ? refused(404, 'NOT_FOUND') : undefined));
    fireEvent.click(await screen.findByRole('button', { name: 'End now… FOUNDING_BETA' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Sign with passkey/ }));
    expect(await screen.findByText('No such campaign.')).toBeTruthy();
  });
});

describe('one presentation of a margin breach', () => {
  it('a campaign proposal: 422 MARGIN_FLOOR_BREACH with the violation', async () => {
    open('FINANCE_ANALYST', FINANCE, (path) =>
      path.endsWith('/validate')
        ? Response.json(OK_CHECK)
        : refused(422, 'MARGIN_FLOOR_BREACH', 'MARGIN_FLOOR', 'violations'),
    );
    await fillProposal();
    await screen.findByTestId('campaign-ok');
    fireEvent.click(proposeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Propose →' }));
    expect(await screen.findByText(`${MARGIN_FLOOR_MESSAGE.title}.`)).toBeTruthy();
    expect(screen.getByTestId('problem').textContent).toContain(MARGIN_FLOOR_MESSAGE.body);
  });
  it('a price list: 422 VALIDATION_FAILED with the same violation (control: another violation is not called a margin breach)', async () => {
    const { opsMessage } = await import('../src/ui/problem');
    const { ApiProblemError } = await import('@prometheus/api-client');
    const failed = (message: string) =>
      new ApiProblemError({
        type: 'x',
        title: 'x',
        status: 422,
        code: 'VALIDATION_FAILED',
        field_errors: [{ path: 'violations', message }],
      } as never);
    expect(opsMessage(failed('MARGIN_FLOOR'))).toEqual(MARGIN_FLOOR_MESSAGE);
    expect(opsMessage(failed('TIER_ORDER'))).not.toEqual(MARGIN_FLOOR_MESSAGE);
  });
});
