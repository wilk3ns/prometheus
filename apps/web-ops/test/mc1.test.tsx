import {
  EXPERIMENT_PROTECTED_FRAGMENTS as CONTRACT_FRAGMENTS,
  EXPERIMENT_SAFE_SLOT_PREFIXES as CONTRACT_PREFIXES,
  FUNNEL_STEPS,
} from '@prometheus/contracts';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observingFetch } from '../src/api';
import { parseEnrolmentFile } from '../src/auth/Enrol';
import type { FeedbackCell, WaterfallCell } from '../src/data';
import { streamPath } from '../src/data';
import { heatTone, heatmap, offsetStamp } from '../src/modules/m7/model';
import { WATERFALL_STEPS, leakOf, splitWindow, stepRatio, summarize } from '../src/modules/m8/model';
import { EXPERIMENT_PROTECTED_FRAGMENTS, EXPERIMENT_SAFE_SLOT_PREFIXES } from '../src/modules/m8/slots';
import { resetCockpitState } from '../src/modules/state';
import { MODULES, canOpen, landingModule, visibleModules } from '../src/nav';
import { createQueryClient, routeTree } from '../src/router';
import {
  OPS_IDLE_MS,
  OPS_IDLE_WARNING_MS,
  endSession,
  idleWarning,
  sessionState,
  signInNotice,
  startSession,
} from '../src/session';

const wf = (day: string, step: number, actors: number | null, suppressed = false): WaterfallCell => ({
  day,
  step,
  step_key: WATERFALL_STEPS[step - 1]?.eventName ?? '',
  suppressed,
  distinct_actors: suppressed ? null : actors,
  retention_from_prev_pct: null,
});

describe('M8 model: every figure from the server cells', () => {
  it('the nine steps are the contracts FUNNEL_STEPS, in order', () => {
    expect(WATERFALL_STEPS.map((s) => [s.ordinal, s.eventName])).toEqual(
      FUNNEL_STEPS.map((s) => [s.ordinal, s.eventName]),
    );
  });

  it('sums daily actors over exposed days only and says how many were suppressed', () => {
    const cells = [
      wf('2026-12-10', 1, 100),
      wf('2026-12-11', 1, 50),
      wf('2026-12-11', 2, 30),
      wf('2026-12-12', 2, null, true),
    ];
    const s = summarize(cells);
    expect(s[0]).toMatchObject({ actors: 150, exposedDays: 2, suppressedDays: 0, pctOfFirst: 100 });
    expect(s[1]).toMatchObject({ actors: 30, suppressedDays: 1, pctOfFirst: 20, dropFromPrevPct: 80 });
    expect(leakOf(s[1]!)).toEqual({ tone: 'crimson', text: '−80.0% VS STEP 01' });
    expect(leakOf(s[0]!).text).toBe('BASE');
  });

  it('a ratio skips a day with a suppressed side and flags it partial (control: none skipped without one)', () => {
    const cells = [
      wf('2026-12-10', 1, 10),
      wf('2026-12-10', 3, 5),
      wf('2026-12-11', 1, 10),
      wf('2026-12-11', 3, null, true),
    ];
    expect(stepRatio(cells, 1, 3)).toEqual({ pct: 50, partial: true, series: [50] });
    expect(stepRatio(cells.slice(0, 2), 1, 3).partial).toBe(false);
  });

  it('splits a 2N answer into the current N days and the prior N', () => {
    const now = new Date('2026-12-14T12:00:00Z');
    const { current, prior } = splitWindow(
      [wf('2026-12-14', 1, 1), wf('2026-12-08', 1, 1), wf('2026-12-07', 1, 1)],
      7,
      now,
    );
    expect(current.map((c) => c.day)).toEqual(['2026-12-14', '2026-12-08']);
    expect(prior.map((c) => c.day)).toEqual(['2026-12-07']);
  });

  it('the safe-slot lists equal the contracts (the bundle copy cannot drift)', () => {
    expect([...EXPERIMENT_SAFE_SLOT_PREFIXES]).toEqual([...CONTRACT_PREFIXES]);
    expect([...EXPERIMENT_PROTECTED_FRAGMENTS]).toEqual([...CONTRACT_FRAGMENTS]);
  });
});

const fb = (
  subject: string,
  surface: string,
  up: number,
  down: number,
  suppressed = false,
): FeedbackCell => ({
  day: '2026-12-10',
  subject_type: subject,
  surface_code: surface,
  suppressed,
  respondents: suppressed ? null : up + down,
  up_count: suppressed ? null : up,
  down_count: suppressed ? null : down,
  neutral_count: suppressed ? null : 0,
});

describe('M7 model', () => {
  it('the heatmap orders subjects by journey and marks an all-suppressed cell null', () => {
    const map = heatmap([
      fb('DOC_VERDICT', 'web', 47, 3),
      fb('VOICE_INTAKE', 'web', 9, 1),
      fb('VOICE_INTAKE', 'tg', 0, 0, true),
    ]);
    expect(map.subjects).toEqual(['VOICE_INTAKE', 'DOC_VERDICT']);
    expect(map.cell('VOICE_INTAKE', 'web')?.negativePct).toBe(10);
    expect(map.cell('VOICE_INTAKE', 'tg')?.negativePct).toBeNull();
    expect(map.cell('DOC_VERDICT', 'tg')).toBeUndefined();
    expect([heatTone(1.9), heatTone(2), heatTone(6)]).toEqual([
      '',
      ' hm-cell-btn--amber',
      ' hm-cell-btn--crimson',
    ]);
  });

  it('trail stamps are offsets from the event', () => {
    expect(offsetStamp('2026-12-10T10:00:00Z', '2026-12-10T10:03:10Z')).toBe('−03:10');
  });

  it('every stream path keeps its subject on older pages (control: the first page has no cursor)', () => {
    const cursor = {
      before_created_at: '2026-12-10T10:00:00.123Z',
      before_id: '0190a0a0-0000-7000-8000-000000000001',
    };
    expect(streamPath('CHECKOUT', cursor)).toBe(
      '/api/v1/admin/looking-glass/stream?limit=50&subject_type=CHECKOUT&before_created_at=2026-12-10T10%3A00%3A00.123Z&before_id=0190a0a0-0000-7000-8000-000000000001',
    );
    expect(streamPath(null, null)).toBe('/api/v1/admin/looking-glass/stream?limit=50');
  });
});

describe('role-aware navigation (capabilities of GET /me)', () => {
  const caps = (...c: string[]) => new Set(c);
  it('shows only what a role may open, and lands on the first built module', () => {
    // WIKI_EDITOR's defaults: LG_AGGREGATE_READ, TELEMETRY_READ, INBOX_*, WIKI_*; no OBS_CORE_READ
    const wiki = caps('LG_AGGREGATE_READ', 'TELEMETRY_READ', 'INBOX_READ', 'WIKI_STUDIO_READ');
    expect(visibleModules(wiki).map((m) => m.id)).toEqual(['m1', 'm2', 'm4', 'm7']);
    // docs/08: M1 is home for every role with the inbox (M-C2)
    expect(landingModule(wiki)).toBe('m1');
    expect(canOpen(MODULES[7]!, wiki)).toBe(false);
    expect(landingModule(caps('OBS_CORE_READ', 'LG_AGGREGATE_READ'))).toBe('m7');
    // FINANCE_ANALYST has no inbox: its first built module is Telemetry
    expect(landingModule(caps('TELEMETRY_READ', 'LG_AGGREGATE_READ', 'OBS_CORE_READ'))).toBe('m2');
    expect(landingModule(caps('OBS_CORE_READ'))).toBe('m8');
    expect(landingModule(caps())).toBeNull();
  });
});

describe('session: idle mirror and 401 observer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionState.value = 'unknown';
    signInNotice.value = null;
  });
  afterEach(() => vi.useRealTimers());

  it('warns at 28 minutes and ends at 30 without a request; a request restarts the clock', async () => {
    startSession();
    vi.advanceTimersByTime(OPS_IDLE_MS - OPS_IDLE_WARNING_MS);
    expect(idleWarning.value).toBe(true);
    const ok = observingFetch(() => Promise.resolve(new Response('{}', { status: 200 })));
    await ok('/api/v1/admin/me');
    expect(idleWarning.value).toBe(false);
    vi.advanceTimersByTime(OPS_IDLE_MS - 1);
    expect(sessionState.value).toBe('active');
    vi.advanceTimersByTime(1);
    expect(sessionState.value).toBe('expired');
    expect(signInNotice.value).toBe('expired');
  });

  it('a 401 ends an active session, except on the login ceremony (control)', async () => {
    startSession();
    const unauth = observingFetch(() => Promise.resolve(new Response('{}', { status: 401 })));
    await unauth('/api/v1/admin/auth/login/verify', { method: 'POST' });
    expect(sessionState.value).toBe('active');
    await unauth('/api/v1/admin/observatory/waterfall?days=28');
    expect(sessionState.value).toBe('expired');
  });

  it('sign-out before any session leaves no notice', () => {
    endSession('signed-out');
    expect(sessionState.value).toBe('signed-out');
    expect(signInNotice.value).toBeNull();
  });
});

describe('enrolment page (R5a M-4)', () => {
  const HOST = 'ops.prometheusedu.localhost';
  const now = new Date('2026-12-14T10:05:00Z');
  const file = (over: Record<string, unknown> = {}, rpId = HOST) =>
    JSON.stringify({
      version: 1,
      email: 'a@b',
      createdAt: '2026-12-14T10:00:00.000Z',
      options: {
        challenge: 'abc',
        rp: { name: 'Prometheus', id: rpId },
        user: { id: 'u', name: 'ops@example.test', displayName: 'Ops Person' },
        pubKeyCredParams: [],
        extensions: { credProps: true },
        ...over,
      },
    });

  it('accepts a whole, unexpired state file for this host, shows its account and drops extensions', () => {
    const r = parseEnrolmentFile(file(), HOST, now);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.file.userName).toBe('ops@example.test');
    expect(r.file.displayName).toBe('Ops Person');
    expect(r.file.expiresAt.toISOString()).toBe('2026-12-14T10:10:00.000Z');
    expect('extensions' in r.file.options).toBe(false);
  });

  it('refuses another relying party, an expired file, bare options and junk', () => {
    expect(parseEnrolmentFile(file({}, 'evil.example'), HOST, now)).toEqual({ ok: false, reason: 'rp' });
    expect(parseEnrolmentFile(file(), HOST, new Date('2026-12-14T10:10:00Z'))).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(
      parseEnrolmentFile(JSON.stringify((JSON.parse(file()) as { options: unknown }).options), HOST, now),
    ).toEqual({ ok: false, reason: 'shape' });
    expect(parseEnrolmentFile('not json', HOST, now)).toEqual({ ok: false, reason: 'shape' });
  });
});

describe('shell through the router (fetch stubbed at the network boundary)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetCockpitState();
    sessionState.value = 'unknown';
  });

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

  it('no session: the passkey sign-in card, no cockpit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{"code":"UNAUTHENTICATED","status":401}', { status: 401 }))),
    );
    mount('/m8');
    expect(await screen.findByRole('button', { name: /sign in with passkey/i })).toBeTruthy();
    expect(screen.queryByRole('complementary', { name: 'Backoffice Modules' })).toBeNull();
  });

  it('a WIKI_EDITOR reaching /m8 by URL is told 403 and the rail does not offer it (control: /m7 opens)', async () => {
    const me = {
      admin_id: 'a',
      role: 'WIKI_EDITOR',
      amr: ['webauthn'],
      capabilities: ['LG_AGGREGATE_READ', 'WIKI_STUDIO_READ'],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes('/admin/me')) return Promise.resolve(Response.json(me));
        if (url.includes('/looking-glass/overview'))
          return Promise.resolve(
            Response.json({ disclosure: 'K5_NO_PII', k_min: 5, window_days: 30, cells: [] }),
          );
        return Promise.resolve(new Response('{"code":"FORBIDDEN","status":403}', { status: 403 }));
      }),
    );
    mount('/m8');
    expect(await screen.findByTestId('forbidden')).toBeTruthy();
    const rail = screen.getByRole('complementary', { name: 'Backoffice Modules' });
    expect(rail.textContent).toContain('Experience Looking Glass');
    expect(rail.textContent).not.toContain('Attention Observatory');
    expect(rail.textContent).toContain('WIKI_EDITOR');
  });

  it('the Looking Glass of a K5 role shows the stream as restricted, never asks for it', async () => {
    const me = {
      admin_id: 'a',
      role: 'STUDENT_SUPPORT',
      amr: ['webauthn'],
      capabilities: ['LG_AGGREGATE_READ'],
    };
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/admin/me')) return Promise.resolve(Response.json(me));
      return Promise.resolve(
        Response.json({
          disclosure: 'K5',
          k_min: 5,
          window_days: 30,
          cells: [fb('VOICE_INTAKE', 'web', 9, 1)],
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    mount('/m7');
    expect(await screen.findByTestId('restricted')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Voice \/ Chat Intake × web: 10.0% negative/ })).toBeTruthy(),
    );
    const urls = fetchMock.mock.calls.map(([u]) => (u instanceof Request ? u.url : u.toString()));
    expect(urls.some((u) => u.includes('/admin/me'))).toBe(true);
    expect(urls.some((u) => u.includes('/stream'))).toBe(false);
  });
});
