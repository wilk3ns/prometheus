// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { payloadSha256 } from '@prometheus/api-client';
import { QueryClientProvider } from '@tanstack/preact-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Experiment, WaterfallCell } from '../src/data';
import { RedactModal } from '../src/modules/m7/RedactModal';
import { ExperimentModal } from '../src/modules/m8/Observatory';
import { PULSE_CELLS, splitWindow, windowAnchor } from '../src/modules/m8/model';
import { createQueryClient } from '../src/router';
import { endSession, joinPeers, sessionState, startSession } from '../src/session';
import { signOutOutcome } from '../src/shell';

// WebAuthn is stubbed at its boundary: the browser library's ceremony
const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args) as unknown,
  startRegistration: vi.fn(),
}));

const ASSERTION = { id: 'cred', rawId: 'cred', type: 'public-key', response: {}, clientExtensionResults: {} };
const EVENT = '0190a0a0-0000-7000-8000-0000000000aa';

function withClient(ui: preact.ComponentChildren) {
  return <QueryClientProvider client={createQueryClient()}>{ui}</QueryClientProvider>;
}

/** Every request the app made: path and parsed JSON body. */
function recordFetch(answer: (path: string) => Response) {
  const calls: { path: string; body: unknown; headers: Headers }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req =
        input instanceof Request ? input : new Request(new URL(String(input), 'http://localhost'), init);
      const path = new URL(req.url).pathname;
      const text = await req.clone().text();
      calls.push({ path, body: text === '' ? undefined : JSON.parse(text), headers: req.headers });
      return answer(path);
    }),
  );
  return calls;
}

beforeEach(() => {
  // the dialog's top layer is not part of happy-dom: open/close are attribute toggles here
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
  startAuthentication.mockReset();
});

describe('H-2: the step-up shows, hashes, signs and sends ONE frozen object (redaction)', () => {
  const mount = () =>
    render(
      withClient(
        <RedactModal open eventId={EVENT} onClose={() => undefined} onDone={() => Promise.resolve()} />,
      ),
    );

  it('shown = signed = sent, and the displayed SHA-256 is the hash of what was sent', async () => {
    startAuthentication.mockResolvedValue(ASSERTION);
    const calls = recordFetch((path) =>
      path.endsWith('/step-up/options')
        ? Response.json({ challenge: 'c', allowCredentials: [] })
        : Response.json({ ok: true }),
    );
    mount();
    fireEvent.input(screen.getByLabelText(/MANDATORY AUDIT REASON/), {
      target: { value: '  abusive language  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    const list = await screen.findByTestId('signed-payload');
    const shown = Object.fromEntries(
      [...list.querySelectorAll('dt')].map((dt) => [
        dt.textContent ?? '',
        dt.nextElementSibling?.textContent ?? '',
      ]),
    );
    // R6 N-8: the whole digest is shown as text
    const sha = /[0-9a-f]{64}/.exec(screen.getByTestId('payload-sha256').textContent ?? '')?.[0];
    fireEvent.click(screen.getByRole('button', { name: /Sign with passkey/ }));
    await waitFor(() => expect(calls).toHaveLength(2));
    const [options, route] = calls;
    expect(options?.path).toBe('/api/v1/admin/step-up/options');
    expect(route?.path).toMatch(/^\/api\/v1\/admin\/looking-glass\/events\/[0-9a-f-]{36}\/redact-comment$/);
    expect(route?.path).toContain(EVENT);
    const signed = (options?.body as { action_type: string; payload: Record<string, unknown> }).payload;
    const sent = (route?.body as { payload: Record<string, unknown>; assertion: unknown }).payload;
    expect((options?.body as { action_type: string }).action_type).toBe('FEEDBACK_COMMENT_REDACT');
    expect(sent).toEqual(signed);
    expect(sent).toEqual({ event_id: EVENT, reason: 'abusive language' });
    expect(shown).toEqual(sent);
    expect(sha).toBe(await payloadSha256(sent));
    expect((route?.body as { assertion: unknown }).assertion).toEqual(ASSERTION);
    expect(route?.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('control: "Edit" discards the frozen payload; the next review freezes the new reason', async () => {
    recordFetch(() => Response.json({}));
    mount();
    const reason = () => screen.getByLabelText(/MANDATORY AUDIT REASON/);
    fireEvent.input(reason(), { target: { value: 'first reason' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    expect((await screen.findByTestId('signed-payload')).textContent).toContain('first reason');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.input(reason(), { target: { value: 'second reason' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    const list = await screen.findByTestId('signed-payload');
    expect(list.textContent).toContain('second reason');
    expect(list.textContent).not.toContain('first reason');
  });

  it('a cancelled passkey sends nothing to the route', async () => {
    startAuthentication.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    const calls = recordFetch(() => Response.json({ challenge: 'c' }));
    mount();
    fireEvent.input(screen.getByLabelText(/MANDATORY AUDIT REASON/), { target: { value: 'reason here' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey/ }));
    expect(await screen.findByText(/cancelled or timed out/)).toBeTruthy();
    expect(calls.map((c) => c.path)).toEqual(['/api/v1/admin/step-up/options']);
  });

  it('a too-short reason is never frozen (control: 3 characters are)', async () => {
    recordFetch(() => Response.json({}));
    mount();
    fireEvent.input(screen.getByLabelText(/MANDATORY AUDIT REASON/), { target: { value: 'ab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    expect(await screen.findByText(/at least 3 characters/)).toBeTruthy();
    expect(screen.queryByTestId('signed-payload')).toBeNull();
    fireEvent.input(screen.getByLabelText(/MANDATORY AUDIT REASON/), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    expect(await screen.findByTestId('signed-payload')).toBeTruthy();
  });
});

const exp = (key: string, pct: number): Experiment => ({
  experiment_key: key,
  slot_key: 'landing.hero',
  variants: ['control', 'b'],
  status: 'RUNNING',
  traffic_pct: pct,
  created_at: '2026-12-10T00:00:00Z',
  started_at: '2026-12-10T00:00:00Z',
  stopped_at: null,
});

describe('H-1 / H-4: the experiment modal', () => {
  function Harness() {
    const [editing, setEditing] = useState(exp('exp_a', 10));
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(false)}>
          harness-close
        </button>
        <button
          type="button"
          onClick={() => {
            setEditing(exp('exp_b', 35));
            setOpen(true);
          }}
        >
          harness-open-b
        </button>
        <button type="button" onClick={() => setOpen(true)}>
          harness-reopen
        </button>
        <ExperimentModal
          key={editing.experiment_key}
          experiment={editing}
          open={open}
          onClose={() => setOpen(false)}
        />
      </>
    );
  }

  it('a Stop chosen for A never reaches B (keyed), nor a reopening of A (reset on open)', async () => {
    render(withClient(<Harness />));
    const stop = () => screen.getByRole<HTMLInputElement>('radio', { name: 'Stop (final)' });
    fireEvent.click(stop());
    expect(stop().checked).toBe(true); // control: the choice is live while the modal is open
    fireEvent.click(screen.getByText('harness-close'));
    fireEvent.click(screen.getByText('harness-reopen'));
    await waitFor(() => expect(stop().checked).toBe(false));
    fireEvent.click(stop());
    fireEvent.click(screen.getByText('harness-close'));
    fireEvent.click(screen.getByText('harness-open-b'));
    await waitFor(() =>
      expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Set traffic' }).checked).toBe(true),
    );
    expect(screen.getByLabelText<HTMLInputElement>('TRAFFIC % (0–100)').value).toBe('35');
  });

  it('shows the mandatory justification and keeps the change disabled until the server records one', () => {
    const calls = recordFetch(() => Response.json({}));
    render(withClient(<ExperimentModal experiment={exp('exp_a', 10)} open onClose={() => undefined} />));
    expect(screen.getByLabelText('MANDATORY AUDIT JUSTIFICATION (MIN 12 CHARS)')).toBeTruthy();
    const apply = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm & Apply →' });
    expect(apply.disabled).toBe(true);
    expect(screen.getByTestId('exp-unavailable').textContent).toContain('Not available yet');
    fireEvent.click(apply);
    expect(calls).toHaveLength(0);
  });
});

describe('H-3: the mockup cells keep their labels; unserved figures say so', () => {
  it('Zone 1 is the mockup five, three of them without a span (step 6 is not measured)', () => {
    expect(PULSE_CELLS.map((c) => c.label)).toEqual([
      'ENGAGED LANDING → CALL',
      'CALL COMPLETION',
      'MATCH → CART',
      'PARENT OPEN → PAY',
      'MEDIAN TIME-TO-SUBMIT',
    ]);
    expect(PULSE_CELLS.filter((c) => c.span === null).map((c) => c.label)).toEqual([
      'MATCH → CART',
      'PARENT OPEN → PAY',
      'MEDIAN TIME-TO-SUBMIT',
    ]);
  });
});

describe('M-5: the period split follows the server window, not the clock', () => {
  const cell = (day: string): WaterfallCell => ({
    day,
    step: 1,
    step_key: 'landing_engaged_10s',
    suppressed: false,
    distinct_actors: 1,
    retention_from_prev_pct: null,
  });
  it('anchors on the latest day of the answer', () => {
    const cells = ['2026-12-01', '2026-12-07', '2026-12-08', '2026-12-14'].map(cell);
    const anchor = windowAnchor(cells);
    expect(anchor?.toISOString().slice(0, 10)).toBe('2026-12-14');
    const { current, prior } = splitWindow(cells, 7, anchor ?? new Date(0));
    expect(current.map((c) => c.day)).toEqual(['2026-12-08', '2026-12-14']);
    expect(prior.map((c) => c.day)).toEqual(['2026-12-01', '2026-12-07']);
    expect(windowAnchor([])).toBeNull();
  });
});

describe('M-1: sign-out claims success only when the server ended the session', () => {
  const answer = (status: number) =>
    recordFetch(() =>
      status === 204
        ? new Response(null, { status })
        : new Response(`{"code":"INTERNAL","status":${String(status)}}`, { status }),
    );
  it('204 and 401 are signed out; 500 and a network failure are not', async () => {
    answer(204);
    expect(await signOutOutcome()).toBe('signed-out');
    answer(401);
    expect(await signOutOutcome()).toBe('signed-out');
    answer(500);
    expect(await signOutOutcome()).toBe('failed');
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('offline'))),
    );
    expect(await signOutOutcome()).toBe('failed');
  });
});

describe('M-2: peer tabs share sign-out over BroadcastChannel', () => {
  it('a sign-out in another tab ends this tab’s session view (control: activity keeps it)', async () => {
    joinPeers();
    startSession();
    const peer = new BroadcastChannel('prometheus-ops-session');
    peer.postMessage({ kind: 'activity' });
    await new Promise((r) => setTimeout(r, 20));
    expect(sessionState.value).toBe('active');
    peer.postMessage({ kind: 'end', reason: 'signed-out' });
    await waitFor(() => expect(sessionState.value).toBe('signed-out'));
    peer.close();
    endSession('signed-out');
  });
});
