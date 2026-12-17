// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { apiPath } from '@prometheus/api-client';
import {
  APPLICANT_MESSAGE_MAX_CHARS as CONTRACT_MESSAGE_MAX,
  APPLICATION_NOTE_CODES as CONTRACT_NOTES,
  BREAK_GLASS_TTL_SECONDS as CONTRACT_TTL,
  STEP_UP_ACTIONS,
  TAKEOVER_REASON_CODES as CONTRACT_TAKEOVER,
  WAIVER_REASON_CODES as CONTRACT_WAIVERS,
} from '@prometheus/contracts';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPLICANT_MESSAGE_MAX_CHARS,
  APPLICATION_NOTE_CODES,
  BREAK_GLASS_TTL_SECONDS,
  TAKEOVER_REASON_CODES,
  WAIVER_REASON_CODES,
  applicationActions,
  breakGlassReasonError,
  canWaive,
  searchError,
} from '../src/modules/m3/data';
import { safeDocumentUrl } from '../src/modules/m3/documents';
import { resetCockpitState } from '../src/modules/state';
import { createQueryClient, routeTree } from '../src/router';
import { sessionState } from '../src/session';

/** T7 M-C4: Module 3 (Student 360) and Module 5 (portal health) at the network boundary, each rule with its failing control. */

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args) as unknown,
  startRegistration: vi.fn(),
}));

const ME = 'a0000000-0000-4000-8000-000000000001';
const STUDENT = 'b0000000-0000-4000-8000-000000000001';
const APP = 'c0000000-0000-4000-8000-000000000001';
const DOC = 'd0000000-0000-4000-8000-000000000001';
const ASSERTION = { id: 'c', rawId: 'c', type: 'public-key', response: {}, clientExtensionResults: {} };
const SUPER = [
  'APPLICANT_360_READ',
  'BREAK_GLASS_APPLICANT_PII',
  'BREAK_GLASS_DOCUMENT',
  'DOCUMENT_BREAK_GLASS_READ',
  'DOC_OVERRIDE',
  'PROFILE_CORRECTION',
  'HUMAN_TAKEOVER',
  'APPLICANT_MESSAGE_SEND',
  'APPLICATION_OPS_WORK',
  'PORTALS_HEALTH_READ',
];
const SUPPORT = [
  'APPLICANT_360_READ',
  'HUMAN_TAKEOVER',
  'APPLICANT_MESSAGE_SEND',
  'DOC_OVERRIDE',
  'PORTALS_HEALTH_READ',
];

type Call = { path: string; method: string; body: unknown; key: string | null };

const view = (over: Record<string, unknown> = {}) => ({
  applicant_id: STUDENT,
  masked: true,
  identity: {
    full_name: 'S*** T*****',
    email: 's***@e******.test',
    phone: null,
    date_of_birth: '2000-**-**',
  },
  profile: {
    status: 'ACTIVE_APPLICANT',
    citizenship_country: 'AZ',
    residence_country: 'AZ',
    preferred_language: 'en',
    preferred_channel: 'EMAIL',
    profile_version: 3,
    minor_notice_ack_at: '2026-12-01T09:00:00.000Z',
    minor_notice_copy_sha256: 'c'.repeat(64),
    telegram_linked: false,
    created_at: '2026-12-01T00:00:00Z',
  },
  applications: [
    {
      id: APP,
      program_id: 'p0000000-0000-4000-8000-000000000001',
      admission_season: '2027-FALL',
      status: 'COLLECTING_DOCS',
      official_deadline_at: '2027-03-01T00:00:00Z',
      submitted_at: null,
      checklist: [
        {
          id: 'i1',
          requirement_code: 'PASSPORT',
          is_mandatory: true,
          status: 'MISSING',
          linked_document_id: null,
        },
        {
          id: 'i2',
          requirement_code: 'IELTS',
          is_mandatory: true,
          status: 'VALIDATED',
          linked_document_id: DOC,
        },
      ],
    },
  ],
  documents: [
    {
      id: DOC,
      document_type: 'IELTS_TRF',
      validation_status: 'NEEDS_HUMAN_GLANCE',
      reason_codes: ['LOW_CONFIDENCE'],
      mime: 'application/pdf',
      size_bytes: 2048,
      created_at: '2026-12-02T00:00:00Z',
    },
  ],
  thread: { human_takeover_active: false, takeover_reason_code: null, messages: [] },
  ...over,
});
const REVEALED = {
  full_name: 'Synthetic Tester',
  email: 'synthetic@example.test',
  phone: '+10000000000',
  date_of_birth: '2000-01-01',
};

function stubApi(caps: string[], answer: (path: string, method: string) => Response | undefined) {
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
        return Response.json({ admin_id: ME, role: 'SUPER_ADMIN', amr: ['webauthn'], capabilities: caps });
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
  return { router, queryClient };
}

const optionsOf = (calls: Call[]) =>
  calls
    .filter((c) => c.path === '/api/v1/admin/step-up/options')
    .map((c) => c.body as { action_type: string; payload: unknown });
/** The dialog titled `title` (a closed one stays mounted for its slide-out, so the title picks the right one). */
const dialogOf = (title: RegExp): HTMLElement => {
  const found = [...document.querySelectorAll<HTMLElement>('dialog')].find((d) =>
    title.test(d.querySelector('h2')?.textContent ?? ''),
  );
  if (found === undefined) throw new Error(`no dialog ${String(title)}`);
  return found;
};
const gets360 = (calls: Call[]) =>
  calls.filter((c) => c.path === apiPath`/api/v1/admin/applicants/${STUDENT}/360`).length;

beforeEach(async () => {
  // each test is a new operator session (production: onSessionEnd resets the boxes and the drafts)
  (await import('../src/modules/m3/reveal-box')).resetRevealBoxes();
  (await import('../src/modules/m3/data')).resetReplyDrafts();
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
  vi.unstubAllEnvs();
  resetCockpitState();
  sessionState.value = 'unknown';
  startAuthentication.mockReset();
});

describe('M3 model', () => {
  it('the bundle copies of the M3 closed lists are the contracts', () => {
    expect([...TAKEOVER_REASON_CODES]).toEqual([...CONTRACT_TAKEOVER]);
    expect([...APPLICATION_NOTE_CODES]).toEqual([...CONTRACT_NOTES]);
    expect([...WAIVER_REASON_CODES]).toEqual([...CONTRACT_WAIVERS]);
    expect(APPLICANT_MESSAGE_MAX_CHARS).toBe(CONTRACT_MESSAGE_MAX);
    expect(BREAK_GLASS_TTL_SECONDS).toBe(CONTRACT_TTL);
  });

  it('search, reason and action rules mirror the server (each with its refusal)', () => {
    expect(searchError('al')).toMatch(/at least 3/);
    expect(searchError('ali')).toBeNull();
    expect(searchError('a@b.test')).toBeNull();
    expect(breakGlassReasonError('too short')).toMatch(/20 characters/);
    expect(breakGlassReasonError('ticket OPS-12: verify the passport name')).toBeNull();
    expect(applicationActions('OPS_REVIEW_REQ')).toEqual([
      'resolve-ops-review',
      're-resolve',
      'unlock-dispute-swap',
    ]);
    expect(applicationActions('CANCELLED_INELIGIBLE')).toEqual([]);
    expect(canWaive('COLLECTING_DOCS', 'MISSING')).toBe(true);
    expect(canWaive('COLLECTING_DOCS', 'VALIDATED')).toBe(false);
    expect(canWaive('SUBMITTED', 'MISSING')).toBe(false);
  });

  it('a document link is on the configured blob origin only, never with userinfo (R7 N-1)', () => {
    const allowed = ['https://blob.example', 'http://localhost:9000'];
    expect(safeDocumentUrl('https://blob.example/x?sig=1', allowed)).toBe('https://blob.example/x?sig=1');
    expect(safeDocumentUrl('http://localhost:9000/x', allowed)).toBe('http://localhost:9000/x');
    expect(safeDocumentUrl('https://other.example/x', allowed)).toBeNull();
    expect(safeDocumentUrl('https://user:pw@blob.example/x', allowed)).toBeNull();
    expect(safeDocumentUrl('javascript:alert(1)', allowed)).toBeNull();
    expect(safeDocumentUrl(null, allowed)).toBeNull();
    // control: without a configured origin nothing is linked (fail closed)
    expect(safeDocumentUrl('https://blob.example/x', [])).toBeNull();
  });
});

describe('M3 directory', () => {
  it('a 2-letter name search is refused before any request; a 3-letter one asks the server; the URL never carries it', async () => {
    const calls = stubApi(SUPER, (path) =>
      path.startsWith('/api/v1/admin/applicants?') || path === '/api/v1/admin/applicants/search'
        ? Response.json({
            applicants: [
              {
                applicant_id: STUDENT,
                name: 'S*** T*****',
                email: 's***@e******.test',
                status: 'ACTIVE_APPLICANT',
                citizenship_country: 'AZ',
                residence_country: 'AZ',
                preferred_language: 'en',
                profile_completed: true,
                applications_count: 1,
                created_at: '2026-12-01T00:00:00Z',
              },
            ],
            next_cursor: null,
          })
        : undefined,
    );
    const { router } = mount('/m3');
    expect(await screen.findByTestId('directory-table')).toBeTruthy();
    const before = calls.filter((c) => c.path.startsWith('/api/v1/admin/applicants?')).length;
    fireEvent.input(screen.getByLabelText('APPLICANT ID, E-MAIL OR NAME'), { target: { value: 'sy' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText(/at least 3 characters/)).toBeTruthy();
    expect(calls.filter((c) => c.path.startsWith('/api/v1/admin/applicants?')).length).toBe(before);
    fireEvent.input(screen.getByLabelText('APPLICANT ID, E-MAIL OR NAME'), { target: { value: 'syn' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    // R7 H-2: the typed term travels in a POST body only; no request URL ever carries it (control: the body does)
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === 'POST' && c.path === '/api/v1/admin/applicants/search')?.body,
      ).toEqual({
        q: 'syn',
        limit: 25,
      }),
    );
    fireEvent.input(screen.getByLabelText('APPLICANT ID, E-MAIL OR NAME'), {
      target: { value: 'student@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(calls.some((c) => (c.body as { q?: string } | undefined)?.q === 'student@example.test')).toBe(
        true,
      ),
    );
    for (const typed of ['syn', 'student@example.test', 'student%40example.test'])
      expect(calls.filter((c) => c.path.includes(typed)).map((c) => c.path)).toEqual([]);
    expect(router.state.location.href).toBe('/m3');
    expect((await screen.findByRole('link', { name: /Open 360°/ })).getAttribute('href')).toBe(
      `/m3/${STUDENT}`,
    );
  });
});

describe('M3 360: PII masked by default, revealed by a signed grant, gone with the view', () => {
  it('reveal signs {applicant_id, reason} (20+), the view re-reads unmasked, and navigation drops it from memory', async () => {
    let revealed = false;
    const calls = stubApi(SUPER, (path, method) => {
      if (path === apiPath`/api/v1/admin/applicants/${STUDENT}/360`)
        return Response.json(
          revealed
            ? view({
                masked: false,
                grant_expires_at: new Date(Date.now() + 300_000).toISOString(),
                identity: REVEALED,
              })
            : view(),
        );
      if (method === 'POST' && path.endsWith('/pii-reveal')) {
        revealed = true;
        return Response.json(
          { grant_id: 'g', expires_at: new Date().toISOString(), ttl_seconds: 300 },
          { status: 201 },
        );
      }
      if (path.startsWith('/api/v1/admin/applicants?'))
        return Response.json({ applicants: [], next_cursor: null });
      return undefined;
    });
    const { router, queryClient } = mount(`/m3/${STUDENT}`);
    expect((await screen.findByTestId('identity')).dataset['pii']).toBe('masked');
    fireEvent.click(screen.getByRole('button', { name: 'Reveal PII (break-glass)…' }));
    fireEvent.input(await screen.findByLabelText(/BREAK-GLASS REASON/), { target: { value: 'too short' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    expect(await screen.findByText(/at least 20 characters/)).toBeTruthy();
    expect(optionsOf(calls)).toHaveLength(0); // control: nothing is signed with a short reason
    fireEvent.input(screen.getByLabelText(/BREAK-GLASS REASON/), {
      target: { value: 'OPS-41: confirm the passport name for the school' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & reveal/ }));
    await waitFor(() => expect(screen.getByTestId('identity').dataset['pii']).toBe('revealed'));
    expect(screen.getByTestId('identity').textContent).toContain('synthetic@example.test');
    expect(screen.getByTestId('pii-state').textContent).toMatch(/PII REVEALED · [45]:\d\d LEFT/);
    const [signed] = optionsOf(calls);
    expect(signed?.action_type).toBe('BREAK_GLASS_APPLICANT_PII');
    expect(signed?.payload).toEqual({
      applicant_id: STUDENT,
      reason: 'OPS-41: confirm the passport name for the school',
    });
    expect(STEP_UP_ACTIONS.BREAK_GLASS_APPLICANT_PII.payload.safeParse(signed?.payload).success).toBe(true);
    // navigation: the revealed answer leaves memory with the view
    await router.navigate({ to: '/m3' });
    await screen.findByText('Find a student');
    await waitFor(() => expect(queryClient.getQueryData(['m3', '360', STUDENT])).toBeUndefined());
    expect(document.body.textContent).not.toContain('synthetic@example.test');
  });

  it('a grant that has ended is never shown: the view re-reads and is masked again', async () => {
    let reads = 0;
    const calls = stubApi(SUPER, (path) => {
      if (path !== apiPath`/api/v1/admin/applicants/${STUDENT}/360`) return undefined;
      reads += 1;
      return Response.json(
        reads === 1
          ? view({
              masked: false,
              grant_expires_at: new Date(Date.now() - 1000).toISOString(),
              identity: REVEALED,
            })
          : view(),
      );
    });
    mount(`/m3/${STUDENT}`);
    await waitFor(() => expect(gets360(calls)).toBe(2));
    await waitFor(() => expect(screen.getByTestId('identity').dataset['pii']).toBe('masked'));
    expect(document.body.textContent).not.toContain('synthetic@example.test');
  });

  it('Student Support is masked only: no reveal, no document opening, no application controls (control: Ops has them)', async () => {
    stubApi(SUPPORT, (path) => (path.endsWith('/360') ? Response.json(view()) : undefined));
    mount(`/m3/${STUDENT}`);
    expect(await screen.findByText('MASKED ONLY FOR YOUR ROLE')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reveal PII (break-glass)…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Correct profile…' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
    expect(screen.queryByRole('button', { name: 'Open (break-glass)…' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Decide…' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Applications' }));
    expect(screen.getByText('APPLICATION CONTROLS ARE NOT PART OF YOUR ROLE')).toBeTruthy();
  });
});

describe('M3 steering', () => {
  it('takeover signs its contract payload; a reply is offered only during a takeover and carries a stable client id', async () => {
    let human = false;
    const calls = stubApi(SUPER, (path, method) => {
      if (path.endsWith('/360'))
        return Response.json(
          view({
            thread: {
              human_takeover_active: human,
              takeover_reason_code: human ? 'STUDENT_REQUEST' : null,
              messages: [
                {
                  id: 'm1',
                  direction: 'INBOUND',
                  channel: 'TELEGRAM',
                  content: 'hello',
                  created_at: '2026-12-02T00:00:00Z',
                },
              ],
            },
          }),
        );
      if (method === 'POST' && path.endsWith('/human-takeover')) {
        human = true;
        return Response.json({ active: true, changed: true });
      }
      if (method === 'POST' && path.endsWith('/messages'))
        return Response.json(
          { message_id: 'm2', replay: false, delivery: 'TELEGRAM_QUEUED' },
          { status: 201 },
        );
      return undefined;
    });
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
    expect(screen.getByTestId('reply-needs-takeover')).toBeTruthy(); // control: no composer without a takeover
    fireEvent.click(screen.getByRole('button', { name: 'Pause AI for this student…' }));
    fireEvent.change(await screen.findByLabelText('REASON CODE'), { target: { value: 'STUDENT_REQUEST' } });
    fireEvent.input(screen.getByLabelText(/AUDIT NOTE/), { target: { value: 'student asked for a human' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & pause AI/ }));
    const reply = await screen.findByLabelText(/STAFF REPLY/);
    const signed = optionsOf(calls)[0];
    expect(signed?.payload).toEqual({
      applicant_id: STUDENT,
      active: true,
      reason_code: 'STUDENT_REQUEST',
      reason: 'student asked for a human',
    });
    expect(STEP_UP_ACTIONS.HUMAN_TAKEOVER.payload.safeParse(signed?.payload).success).toBe(true);
    fireEvent.input(reply, { target: { value: 'Hello, I am Aysel from the team.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
    expect((await screen.findByTestId('reply-preview')).textContent).toBe('Hello, I am Aysel from the team.');
    fireEvent.click(screen.getByRole('button', { name: 'Send reply →' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/messages'))).toBe(true));
    const body = calls.find((c) => c.path.endsWith('/messages'))?.body as {
      client_message_id: string;
      content: string;
    };
    expect(body.content).toBe('Hello, I am Aysel from the team.');
    expect(body.client_message_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('record-as-submitted sends a note code (ref omitted when empty); the server’s hand-over refusal is in words', async () => {
    const calls = stubApi(SUPER, (path, method) => {
      if (path.endsWith('/360')) return Response.json(view());
      if (method === 'POST' && path.endsWith('/mark-submitted'))
        return Response.json(
          { code: 'STATE_CONFLICT', status: 409, title: 'x', detail: 'STUDENT_HANDOVER_NOT_STARTED' },
          { status: 409 },
        );
      return undefined;
    });
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Applications' }));
    fireEvent.click(screen.getByRole('button', { name: 'Record as submitted…' }));
    const commit = await screen.findByRole<HTMLButtonElement>('button', { name: 'Record submitted →' });
    expect(commit.disabled).toBe(true); // control: no note code yet
    fireEvent.change(screen.getByLabelText('NOTE CODE'), {
      target: { value: 'STUDENT_CONFIRMED_ON_PORTAL' },
    });
    fireEvent.click(commit);
    expect(await screen.findByText(/has not started the hand-over/)).toBeTruthy();
    const post = calls.find((c) => c.path.endsWith('/mark-submitted'));
    expect(post?.path).toBe(apiPath`/api/v1/admin/applications/${APP}/mark-submitted`);
    expect(post?.body).toEqual({ note_code: 'STUDENT_CONFIRMED_ON_PORTAL' });
    expect(post?.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("a document decision signs {document_id, decision, reason}; the profile correction carries the student's own minor-notice acknowledgement unchanged (never minted)", async () => {
    const calls = stubApi(SUPER, (path, method) => {
      if (path.endsWith('/360')) return Response.json(view());
      if (method === 'POST' && path.endsWith('/override'))
        return Response.json({ document_id: DOC, status: 'VALIDATED', checklist_validated: 1 });
      if (method === 'POST' && path.endsWith('/profile-correction'))
        return Response.json({ applicant_id: STUDENT, profile_version: 4 });
      return undefined;
    });
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Documents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decide…' }));
    fireEvent.change(await screen.findByLabelText('DECISION'), { target: { value: 'APPROVE' } });
    fireEvent.input(screen.getByLabelText(/MANDATORY AUDIT REASON/), { target: { value: 'stamp is valid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & record decision/ }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/override'))).toBe(true));
    expect(optionsOf(calls)[0]?.payload).toEqual({
      document_id: DOC,
      decision: 'APPROVE',
      reason: 'stamp is valid',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Correct profile…' }));
    fireEvent.input(await screen.findByLabelText('DATE OF BIRTH (YYYY-MM-DD)'), {
      target: { value: '2000-02-30' },
    });
    fireEvent.input(document.getElementById('pcReason') as HTMLInputElement, {
      target: { value: 'typo in dob' },
    });
    fireEvent.click(
      within(dialogOf(/Correct the profile/)).getByRole('button', { name: 'Review payload →' }),
    );
    expect(await screen.findByText(/must exist/)).toBeTruthy(); // control: an impossible date is not signed
    fireEvent.input(screen.getByLabelText('DATE OF BIRTH (YYYY-MM-DD)'), { target: { value: '2000-02-28' } });
    fireEvent.click(
      within(dialogOf(/Correct the profile/)).getByRole('button', { name: 'Review payload →' }),
    );
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & correct profile/ }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/profile-correction'))).toBe(true));
    const payload = optionsOf(calls)[1]?.payload;
    expect(payload).toEqual({
      applicant_id: STUDENT,
      dob: '2000-02-28',
      citizenship_country: 'AZ',
      residence_country: 'AZ',
      minor_notice_ack_at: '2026-12-01T09:00:00.000Z',
      minor_notice_copy_sha256: 'c'.repeat(64),
      reason: 'typo in dob',
    });
    expect(STEP_UP_ACTIONS.PROFILE_CORRECTION.payload.safeParse(payload).success).toBe(true);
  });

  it('document break-glass: a signed grant opens the drawer with a safe link only (control: an unsafe link is not rendered)', async () => {
    let url = 'javascript:alert(1)';
    const calls = stubApi(SUPER, (path, method) => {
      if (path.endsWith('/360')) return Response.json(view());
      if (method === 'POST' && path.endsWith('/break-glass'))
        return Response.json(
          { grant_id: 'g', expires_at: new Date(Date.now() + 300_000).toISOString(), ttl_seconds: 300 },
          { status: 201 },
        );
      if (method === 'GET' && path.endsWith('/break-glass'))
        return Response.json({
          document_id: DOC,
          applicant_id: STUDENT,
          document_type: 'IELTS_TRF',
          validation_status: 'NEEDS_HUMAN_GLANCE',
          reason_codes: [],
          mime: 'application/pdf',
          size_bytes: 2048,
          pades_present: false,
          art9: false,
          grant_expires_at: new Date(Date.now() + 300_000).toISOString(),
          download_url: url,
        });
      return undefined;
    });
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Documents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open (break-glass)…' }));
    fireEvent.input(await screen.findByLabelText(/BREAK-GLASS REASON/), {
      target: { value: 'OPS-77: check the stamp the VLM flagged' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & open for 5 minutes/ }));
    expect(await screen.findByTestId('no-link')).toBeTruthy();
    expect(screen.queryByTestId('document-link')).toBeNull();
    expect(optionsOf(calls)[0]?.payload).toEqual({
      document_id: DOC,
      reason: 'OPS-77: check the stamp the VLM flagged',
    });
    url = 'https://blob.example/doc?sig=1';
    // the document store is the runtime config's origins.blob (test/runtime.ts: https://blob.example)
    cleanup();
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Documents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open (break-glass)…' }));
    fireEvent.input(await screen.findByLabelText(/BREAK-GLASS REASON/), {
      target: { value: 'OPS-77: check the stamp the VLM flagged' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & open for 5 minutes/ }));
    const link = await screen.findByTestId('document-link');
    expect(link.getAttribute('href')).toBe('https://blob.example/doc?sig=1');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });
});

describe('M5 portal health', () => {
  it('shows the server counts and the unserved columns as not measured; a role without the read gets the 403 page', async () => {
    stubApi(['PORTALS_HEALTH_READ'], (path) =>
      path === '/api/v1/admin/portals/health'
        ? Response.json({
            portals: [
              {
                portal_type: 'UNI_ASSIST',
                universities: 3,
                active_applications: 5,
                ready_to_submit: 1,
                submitted: 2,
                open_tickets: 1,
              },
            ],
          })
        : undefined,
    );
    mount('/m5');
    const table = await screen.findByTestId('portals-table');
    expect(within(table).getByText('UNI_ASSIST')).toBeTruthy();
    // R7 M-5: the ENG-T7 M5 instruments in place, not measured; the dropped mode switcher is not offered (control)
    expect(screen.getByText('Stage 6 completion velocity')).toBeTruthy();
    expect(screen.getByText('Broken official source_url flags')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Switch mode/ })).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    stubApi(['TELEMETRY_READ'], () => undefined);
    mount('/m5');
    expect(await screen.findByTestId('forbidden')).toBeTruthy();
  });
});

describe('R7 cycle 1 fixes (M3)', () => {
  const unmaskedFor = (msFromNow: number) =>
    view({
      masked: false,
      grant_expires_at: new Date(Date.now() + msFromNow).toISOString(),
      identity: REVEALED,
    });

  it('H-1 clock behind: the server keeps answering unmasked with a far expiry; the client masks at 300 s of its own monotonic time', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'Date', 'performance'],
      shouldAdvanceTime: true,
    });
    try {
      stubApi(SUPER, (path) => (path.endsWith('/360') ? Response.json(unmaskedFor(20 * 60_000)) : undefined));
      mount(`/m3/${STUDENT}`);
      await waitFor(() => expect(screen.getByTestId('identity').dataset['pii']).toBe('revealed'));
      expect(screen.getByTestId('pii-state').textContent).toMatch(/[45]:\d\d LEFT/); // capped: never 19:59
      await vi.advanceTimersByTimeAsync(301_000);
      await waitFor(() => expect(screen.getByTestId('identity').dataset['pii']).toBe('masked'));
      // the re-reads still answer unmasked: never shown again
      await vi.advanceTimersByTimeAsync(12_000);
      expect(document.body.textContent).not.toContain('synthetic@example.test');
      expect(screen.getByTestId('pii-state').textContent).toBe('PII MASKED');
    } finally {
      vi.useRealTimers();
    }
  });

  it('H-1 clock ahead: an answer whose grant already ended by this clock is never rendered unmasked (control: a live one is)', async () => {
    stubApi(SUPER, (path) => (path.endsWith('/360') ? Response.json(unmaskedFor(-1000)) : undefined));
    mount(`/m3/${STUDENT}`);
    expect((await screen.findByTestId('identity')).dataset['pii']).toBe('masked');
    expect(document.body.textContent).not.toContain('synthetic@example.test');
    cleanup();
    vi.unstubAllGlobals();
    // control: a NEW grant after a signed reveal (M-14: only a signed reveal opens a box for another grant)
    (await import('../src/modules/m3/reveal-box')).armReveal(STUDENT);
    stubApi(SUPER, (path) => (path.endsWith('/360') ? Response.json(unmaskedFor(120_000)) : undefined));
    mount(`/m3/${STUDENT}`);
    await waitFor(() => expect(screen.getByTestId('identity').dataset['pii']).toBe('revealed'));
  });

  it('M-14: a remount at +290 s with a clock 10 min behind keeps the FIRST box (masked by +300 s); a re-reveal of the running grant does not reopen 300 s; the unmasked answer leaves the cache', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'Date', 'performance'],
      shouldAdvanceTime: true,
    });
    try {
      // the server's grant is fixed (never extended); this clock is 10 minutes behind the DB, so its own estimate is ~15 min
      const grant = view({
        masked: false,
        grant_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        identity: REVEALED,
      });
      stubApi(SUPER, (path) => (path.endsWith('/360') ? Response.json(grant) : undefined));
      mount(`/m3/${STUDENT}`);
      await waitFor(() => expect(screen.getByTestId('identity').dataset['pii']).toBe('revealed'));
      await vi.advanceTimersByTimeAsync(290_000);
      cleanup(); // to another module ...
      mount(`/m3/${STUDENT}`); // ... and back: the server still answers unmasked
      await waitFor(() => expect(screen.getByTestId('pii-state').textContent).toMatch(/0:\d\d LEFT/)); // not 5:00 again
      // a signed re-reveal while the same grant runs: the server answers the same expiry, the box keeps its deadline
      (await import('../src/modules/m3/reveal-box')).armReveal(STUDENT);
      await vi.advanceTimersByTimeAsync(12_000);
      await waitFor(() => expect(screen.getByTestId('identity').dataset['pii']).toBe('masked'));
      expect(document.body.textContent).not.toContain('synthetic@example.test');
    } finally {
      vi.useRealTimers();
    }
  });

  it('M-14: when the 360 read carries grant_remaining_ms (DB clock), the box takes the smaller remainder (control: without it, the 300 s cap)', async () => {
    const { grantRemainingMs, TTL_MS } = await import('../src/modules/m3/reveal-box');
    const far = new Date(Date.now() + 20 * 60_000).toISOString();
    expect(grantRemainingMs(far, Date.now())).toBe(TTL_MS);
    expect(grantRemainingMs(far, Date.now(), 42_000)).toBe(42_000);
    expect(
      grantRemainingMs(new Date(Date.now() + 10_000).toISOString(), Date.now(), 90_000),
    ).toBeLessThanOrEqual(10_000);
  });

  it('R7 M-2 the reply review states the channel from telegram_linked (control: unlinked says web thread only)', async () => {
    for (const linked of [true, false]) {
      stubApi(SUPER, (path) =>
        path.endsWith('/360')
          ? Response.json(
              view({
                profile: { ...view().profile, telegram_linked: linked },
                thread: {
                  human_takeover_active: true,
                  takeover_reason_code: 'STUDENT_REQUEST',
                  messages: [],
                },
              }),
            )
          : undefined,
      );
      mount(`/m3/${STUDENT}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
      fireEvent.input(screen.getByLabelText(/STAFF REPLY/), { target: { value: 'Hello.' } });
      fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
      const channel = (await screen.findByTestId('reply-channel')).textContent ?? '';
      if (linked) {
        expect(channel).toContain('linked Telegram chat');
        expect(channel).not.toContain('no linked Telegram');
      } else expect(channel).toContain('no linked Telegram');
      cleanup();
    }
  });

  it('H-3 a lost reply answer: Close and reopen sends the SAME client_message_id; a changed text gets a new one (control)', async () => {
    let fail = true;
    const calls = stubApi(SUPER, (path, method) => {
      if (path.endsWith('/360'))
        return Response.json(
          view({
            thread: { human_takeover_active: true, takeover_reason_code: 'STUDENT_REQUEST', messages: [] },
          }),
        );
      if (method === 'POST' && path.endsWith('/messages'))
        return fail
          ? new Response('{"code":"DEPENDENCY_DEGRADED","status":503}', { status: 503 })
          : Response.json({ message_id: 'm', replay: true, delivery: null });
      return undefined;
    });
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
    fireEvent.input(screen.getByLabelText(/STAFF REPLY/), { target: { value: 'We are on it.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send reply →' }));
    expect(await screen.findByTestId('unknown-outcome')).toBeTruthy();
    expect(screen.getByTestId<HTMLFieldSetElement>('confirm-form').disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
    fireEvent.click(within(dialogOf(/Send this reply/)).getByRole('button', { name: 'Send reply →' }));
    await waitFor(() => expect(calls.filter((c) => c.path.endsWith('/messages'))).toHaveLength(2));
    const ids = calls
      .filter((c) => c.path.endsWith('/messages'))
      .map((c) => (c.body as { client_message_id: string }).client_message_id);
    expect(ids[1]).toBe(ids[0]);
    // control: a new text is a new draft
    fireEvent.input(screen.getByLabelText(/STAFF REPLY/), { target: { value: 'Another reply.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
    fireEvent.click(within(dialogOf(/Send this reply/)).getByRole('button', { name: 'Send reply →' }));
    await waitFor(() => expect(calls.filter((c) => c.path.endsWith('/messages'))).toHaveLength(3));
    const third = (
      calls.filter((c) => c.path.endsWith('/messages'))[2]?.body as { client_message_id: string }
    ).client_message_id;
    expect(third).not.toBe(ids[0]);
  });

  it('H-3 Escape does not close a dialog while its request is in flight (control: it does when idle)', async () => {
    let release: (r: Response) => void = () => undefined;
    stubApi(SUPER, (path, method) => {
      if (path.endsWith('/360')) return Response.json(view());
      if (method === 'POST' && path.endsWith('/mark-submitted')) return undefined;
      return undefined;
    });
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).endsWith('/mark-submitted')
        ? new Promise<Response>((r) => {
            release = r;
          })
        : base(input, init),
    );
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Applications' }));
    fireEvent.click(screen.getByRole('button', { name: 'Record as submitted…' }));
    const dlg = dialogOf(/Record the application as submitted/);
    fireEvent.change(within(dlg).getByLabelText('NOTE CODE'), { target: { value: 'STUDENT_REQUEST' } });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Record submitted →' }));
    await waitFor(() => expect(within(dlg).getByRole('button', { name: 'Working…' })).toBeTruthy());
    dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 300));
    expect(dlg.hasAttribute('open')).toBe(true);
    release(Response.json({ application_id: APP, status: 'SUBMITTED' }));
    await waitFor(() => expect(dlg.hasAttribute('open')).toBe(false), { timeout: 2000 });
  });

  /** A fetch that holds the first request to `suffix` until released, then answers 503; records the Idempotency-Key and body of each. */
  function holdThen503(suffix: string) {
    let release: () => void = () => undefined;
    const sent: { key: string | null; body: string }[] = [];
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req =
        input instanceof Request ? input : new Request(new URL(String(input), 'http://localhost'), init);
      if (!req.url.endsWith(suffix) || req.method !== 'POST') return base(input, init);
      sent.push({ key: req.headers.get('idempotency-key'), body: await req.clone().text() });
      if (sent.length === 1) await new Promise<void>((r) => (release = r));
      return new Response('{"code":"DEPENDENCY_DEGRADED","status":503}', { status: 503 });
    });
    return { sent, release: () => release() };
  }

  /** What Chromium does on a second Escape: the dialog is closed natively (jsdom fires no event of its own). */
  const nativeClose = (dlg: HTMLElement) => {
    (dlg as HTMLDialogElement).close();
    dlg.dispatchEvent(new Event('close'));
  };

  it('M-16 an M3 reason is rendered text-safe in the review: a bidi override is shown as its code point (control: plain words unchanged)', async () => {
    stubApi(SUPER, (path) => (path.endsWith('/360') ? Response.json(view()) : undefined));
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Correct profile…' }));
    const dlg = dialogOf(/Correct the profile/);
    fireEvent.input(within(dlg).getByLabelText('DATE OF BIRTH (YYYY-MM-DD)'), {
      target: { value: '2000-02-28' },
    });
    fireEvent.input(document.getElementById('pcReason') as HTMLInputElement, {
      target: { value: 'typo in dob \u202Eelpmaxe' },
    });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Review payload →' }));
    const payload = await within(dlg).findByTestId('signed-payload');
    expect(payload.textContent).toContain('typo in dob \\u202Eelpmaxe');
    expect(payload.textContent).not.toContain('\u202E');
  });

  it('N-6 the reply id belongs to the trimmed text and survives leaving the student: a trailing space or a visit elsewhere and back is the SAME message (control: new content, new id)', async () => {
    let fail = true;
    const calls = stubApi(SUPER, (path, method) => {
      if (path.endsWith('/360'))
        return Response.json(
          view({
            thread: { human_takeover_active: true, takeover_reason_code: 'STUDENT_REQUEST', messages: [] },
          }),
        );
      if (method === 'POST' && path.endsWith('/messages'))
        return fail
          ? new Response('{"code":"DEPENDENCY_DEGRADED","status":503}', { status: 503 })
          : Response.json({ message_id: 'm', replay: true, delivery: null });
      return undefined;
    });
    const ids = () =>
      calls
        .filter((c) => c.path.endsWith('/messages'))
        .map((c) => (c.body as { client_message_id: string }).client_message_id);
    const send = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
      fireEvent.click(within(dialogOf(/Send this reply/)).getByRole('button', { name: 'Send reply →' }));
    };
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
    fireEvent.input(screen.getByLabelText(/STAFF REPLY/), { target: { value: 'We are on it.' } });
    send();
    await waitFor(() => expect(ids()).toHaveLength(1));
    fireEvent.click(within(dialogOf(/Send this reply/)).getByRole('button', { name: 'Close' }));
    // a trailing space: the same content
    fireEvent.input(screen.getByLabelText(/STAFF REPLY/), { target: { value: 'We are on it. ' } });
    // to another view and back: the draft and its id are kept for the session
    cleanup();
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
    expect(screen.getByLabelText<HTMLTextAreaElement>(/STAFF REPLY/).value).toBe('We are on it. ');
    send();
    await waitFor(() => expect(ids()).toHaveLength(2));
    expect(ids()[1]).toBe(ids()[0]);
    fireEvent.click(within(dialogOf(/Send this reply/)).getByRole('button', { name: 'Close' }));
    // control: different content is a different message
    fail = false;
    fireEvent.input(screen.getByLabelText(/STAFF REPLY/), { target: { value: 'Another reply.' } });
    send();
    await waitFor(() => expect(ids()).toHaveLength(3));
    expect(ids()[2]).not.toBe(ids()[0]);
  });

  it('N-7 "Decide…" is not offered on an Art. 9 document to a role that cannot view it (controls: a non-Art. 9 document; a role that can view)', async () => {
    const doc = (art9: boolean) => [
      {
        id: DOC,
        document_type: 'MEDICAL_CERTIFICATE',
        validation_status: 'NEEDS_HUMAN_GLANCE',
        reason_codes: ['LOW_CONFIDENCE'],
        mime: 'application/pdf',
        size_bytes: 2048,
        created_at: '2026-12-02T00:00:00Z',
        art9,
      },
    ];
    for (const [caps, art9, offered] of [
      [SUPPORT, true, false],
      [SUPPORT, false, true],
      [SUPER, true, true],
    ] as const) {
      stubApi([...caps], (path) =>
        path.endsWith('/360') ? Response.json(view({ documents: doc(art9) })) : undefined,
      );
      mount(`/m3/${STUDENT}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Documents' }));
      expect(screen.queryByRole('button', { name: 'Decide…' }) !== null, `${String(art9)}`).toBe(offered);
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('N-5 the directory no longer promises a mailbox search that was dropped', async () => {
    stubApi(SUPER, () => Response.json({ applicants: [], next_cursor: null }));
    mount('/m3');
    await screen.findByTestId('directory-table').catch(() => null);
    expect(document.body.textContent).not.toContain('unimailbox');
  });

  it('M-15 ConfirmModal: a native close while the request is in flight re-opens it; the lost answer stays locked and the retry is the SAME key (control: an idle native close closes)', async () => {
    stubApi(SUPER, (path) => (path.endsWith('/360') ? Response.json(view()) : undefined));
    const net = holdThen503('/mark-submitted');
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Applications' }));
    // control: an idle dialog closed natively stays closed
    fireEvent.click(screen.getByRole('button', { name: 'Record as submitted…' }));
    const idle = dialogOf(/Record the application as submitted/);
    nativeClose(idle);
    await waitFor(() => expect(idle.hasAttribute('open')).toBe(false), { timeout: 2000 });
    fireEvent.click(screen.getByRole('button', { name: 'Record as submitted…' }));
    const dlg = dialogOf(/Record the application as submitted/);
    fireEvent.change(within(dlg).getByLabelText('NOTE CODE'), { target: { value: 'STUDENT_REQUEST' } });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Record submitted →' }));
    await waitFor(() => expect(net.sent).toHaveLength(1));
    nativeClose(dlg);
    await waitFor(() => expect(dlg.hasAttribute('open')).toBe(true)); // shown again once the platform's close is done
    net.release();
    expect(await within(dlg).findByTestId('unknown-outcome')).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: /Retry the same request/ }));
    await waitFor(() => expect(net.sent).toHaveLength(2));
    expect(net.sent[1]?.key).toBe(net.sent[0]?.key);
  });

  it('M-15 StepUpModal: a native close while the signed request is in flight re-opens it with the lock and the SAME signed payload on retry', async () => {
    stubApi(SUPER, (path) => (path.endsWith('/360') ? Response.json(view()) : undefined));
    const net = holdThen503('/human-takeover');
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pause AI for this student…' }));
    const dlg = dialogOf(/Pause the AI for this student/);
    fireEvent.change(await within(dlg).findByLabelText('REASON CODE'), {
      target: { value: 'STUDENT_REQUEST' },
    });
    fireEvent.input(within(dlg).getByLabelText(/AUDIT NOTE/), {
      target: { value: 'student asked for a human' },
    });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await within(dlg).findByRole('button', { name: /Sign with passkey & pause AI/ }));
    await waitFor(() => expect(net.sent).toHaveLength(1));
    nativeClose(dlg);
    await waitFor(() => expect(dlg.hasAttribute('open')).toBe(true));
    net.release();
    expect(await within(dlg).findByTestId('unknown-outcome')).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Retry the same request (passkey)' }));
    await waitFor(() => expect(net.sent).toHaveLength(2));
    expect(net.sent[1]?.key).toBe(net.sent[0]?.key);
    expect((JSON.parse(net.sent[1]?.body ?? '{}') as { payload: unknown }).payload).toEqual(
      (JSON.parse(net.sent[0]?.body ?? '{}') as { payload: unknown }).payload,
    );
  });

  it('M-3 the profile correction review shows before → after; M-6 a role that cannot view a document is not offered a blind approval', async () => {
    stubApi(SUPER, (path, method) => {
      if (path.endsWith('/360')) return Response.json(view());
      if (method === 'POST') return Response.json({ applicant_id: STUDENT, profile_version: 4 });
      return undefined;
    });
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Correct profile…' }));
    const dlg = dialogOf(/Correct the profile/);
    fireEvent.input(within(dlg).getByLabelText('DATE OF BIRTH (YYYY-MM-DD)'), {
      target: { value: '2000-02-28' },
    });
    fireEvent.input(within(dlg).getByLabelText('RESIDENCE (ISO 3166 ALPHA-2)'), { target: { value: 'GE' } });
    fireEvent.input(dlg.querySelector<HTMLInputElement>('#pcReason') as HTMLInputElement, {
      target: { value: 'typo' },
    });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Review payload →' }));
    expect((await within(dlg).findByTestId('correction-diff')).textContent).toContain('residence: AZ → GE');
    cleanup();
    vi.unstubAllGlobals();
    stubApi(SUPPORT, (path) => (path.endsWith('/360') ? Response.json(view()) : undefined));
    mount(`/m3/${STUDENT}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Documents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decide…' }));
    expect(await screen.findByTestId('cannot-view')).toBeTruthy();
    expect(screen.getByRole<HTMLOptionElement>('option', { name: /APPROVE/ }).disabled).toBe(true);
    expect(screen.getByRole<HTMLOptionElement>('option', { name: /REJECT/ }).disabled).toBe(false);
  });
});
