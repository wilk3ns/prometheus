// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';

// R4a M-1: the app.'s telemetry follows the account signed in NOW: off before that account's /me, off after its switch, off on sign-out
// or an account change (queue dropped), and an event recorded under one account is never sent with another account's bearer.
vi.mock('../src/session/app-session', async () => {
  const { createSession } = await import('../src/session/session');
  return { session: createSession({ channel: false, locks: { request: (_name, work) => work() } }) };
});

const { session } = await import('../src/session/app-session');
const { applyPrivacy, telemetry, trackIntakeStarted } = await import('../src/telemetry');

const A = '6f1c1f1e-0d7c-4c5e-9f4b-2f8f1d2a3b4c';
const B = '0b4f1d8e-5c2a-4f3b-8e7d-1a2b3c4d5e6f';
const tokens = (applicant: string, access: string) => ({
  access_token: access,
  token_type: 'Bearer' as const,
  expires_in: 900,
  applicant_id: applicant,
  profile_completed: true,
});

const sent: { authorization: string | undefined; body: string }[] = [];
vi.stubGlobal(
  'fetch',
  vi.fn((_target: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    sent.push({
      authorization: headers['authorization'],
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return Promise.resolve(new Response(null, { status: 202 }));
  }),
);

describe('app telemetry consent follows the current account (R4a M-1)', () => {
  afterEach(() => {
    telemetry.flush();
    sent.splice(0);
    session.forget();
  });

  it('refuses before sign-in and before the account’s own /me; collects once /me says analytics on', () => {
    expect(trackIntakeStarted('voice')).toBe(false);
    session.signedIn(tokens(A, 'token-a'));
    expect(trackIntakeStarted('voice')).toBe(false);
    applyPrivacy({ applicant_id: A, analytics_opt_out: false });
    expect(trackIntakeStarted('voice')).toBe(true);
  });

  it('the Settings switch (analytics_opt_out: true) stops collection at once and drops what was queued', () => {
    session.signedIn(tokens(A, 'token-a'));
    applyPrivacy({ applicant_id: A, analytics_opt_out: false });
    expect(trackIntakeStarted('chat')).toBe(true);
    applyPrivacy({ applicant_id: A, analytics_opt_out: true });
    expect(trackIntakeStarted('chat')).toBe(false);
    telemetry.flush();
    expect(sent).toEqual([]);
  });

  it('sign-out turns collection off and drops the queue', () => {
    session.signedIn(tokens(A, 'token-a'));
    applyPrivacy({ applicant_id: A, analytics_opt_out: false });
    expect(trackIntakeStarted('voice')).toBe(true);
    session.forget();
    expect(trackIntakeStarted('voice')).toBe(false);
    telemetry.flush();
    expect(sent).toEqual([]);
  });

  it('an account switch never sends A’s queued event with B’s bearer; another account’s /me cannot turn B on', () => {
    session.signedIn(tokens(A, 'token-a'));
    applyPrivacy({ applicant_id: A, analytics_opt_out: false });
    expect(trackIntakeStarted('voice')).toBe(true);
    // B signs in on the same tab before the batch left
    session.signedIn(tokens(B, 'token-b'));
    telemetry.flush();
    expect(sent).toEqual([]);
    applyPrivacy({ applicant_id: A, analytics_opt_out: false });
    expect(trackIntakeStarted('voice')).toBe(false);
    applyPrivacy({ applicant_id: B, analytics_opt_out: false });
    expect(trackIntakeStarted('voice')).toBe(true);
    telemetry.flush();
    expect(sent.map((s) => s.authorization)).toEqual(['Bearer token-b']);
    expect(sent[0]?.body).not.toContain('token-a');
  });

  it('failing control: the account subscription is what turns collection off (an account change alone, no sign-out call)', () => {
    session.signedIn(tokens(A, 'token-a'));
    applyPrivacy({ applicant_id: A, analytics_opt_out: false });
    expect(trackIntakeStarted('voice')).toBe(true);
    // only the account signal changes (as a refresh adopting another account would): the subscription must react
    session.account.value = { applicantId: B, profileCompleted: true };
    expect(trackIntakeStarted('voice')).toBe(false);
    telemetry.flush();
    expect(sent).toEqual([]);
  });
});
