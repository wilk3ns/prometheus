import { ApiProblemError, createApiClient } from '@prometheus/api-client';
import type { FeedbackEligibilityResponse } from '@prometheus/contracts';
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { userEvent } from '@testing-library/user-event';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BANK,
  FeedbackWhisper,
  ParentPulse,
  parentPulseApi,
  parseEligibility,
  whisperApi,
  type WhisperApi,
} from '../src/index.js';

const TOKEN = 'p'.repeat(64);
const SUBJECT = {
  subject_type: 'MATCH_RESULT',
  target_id: '7d0c4f0e-2b6a-4c1e-9a43-1f8f3c2b9d10',
  surface_code: 'matches.list',
} as const;
const TEXT = {
  prompt: 'Did these match rules look accurate?',
  positive: 'Spot on',
  negative: 'Something off',
};
const REASONS = [
  { code: 'BUDGET_MISMATCH', label: 'Budget' },
  { code: 'MAJOR_IRRELEVANT', label: 'Major' },
];

const eligible: FeedbackEligibilityResponse = {
  eligible: true,
  prompt: {
    token: TOKEN,
    subject_type: 'MATCH_RESULT',
    target_id: SUBJECT.target_id,
    surface_code: SUBJECT.surface_code,
    expires_at: '2026-12-13T12:00:00.000Z',
  },
  suppressed_reason: null,
};

function fakeApi(answer: Promise<FeedbackEligibilityResponse> = Promise.resolve(eligible)) {
  return {
    eligibility: vi.fn((..._args: Parameters<WhisperApi['eligibility']>) => answer),
    submit: vi.fn((..._args: Parameters<WhisperApi['submit']>) => Promise.resolve()),
    dismiss: vi.fn((..._args: Parameters<WhisperApi['dismiss']>) => Promise.resolve()),
  } satisfies WhisperApi;
}

beforeEach(() => {
  history.replaceState(null, '', '/en/app/matches?tab=all#t=secret');
});

afterEach(cleanup);

describe('<FeedbackWhisper /> (U-3)', () => {
  it('renders only after an eligible answer, and asks with after_error when the surface just failed', async () => {
    const api = fakeApi();
    render(
      <FeedbackWhisper api={api} subject={SUBJECT} locale="en" text={TEXT} reasons={REASONS} afterError />,
    );
    expect(screen.queryByRole('region')).toBeNull();
    expect(await screen.findByRole('region', { name: TEXT.prompt })).toBeTruthy();
    expect(api.eligibility.mock.calls[0]?.[0]).toEqual({ ...SUBJECT, after_error: true });
  });

  it.each([
    [
      'refused',
      () => Promise.resolve({ eligible: false, prompt: null, suppressed_reason: 'SESSION_LIMIT' } as const),
    ],
    [
      'a 5xx',
      () =>
        Promise.reject(
          new ApiProblemError({
            type: '',
            title: '',
            status: 503,
            code: 'SERVICE_UNAVAILABLE',
            trace_id: '',
          }),
        ),
    ],
  ])('renders nothing when eligibility is %s', async (_, answer) => {
    const api = fakeApi(answer());
    const { container } = render(
      <FeedbackWhisper api={api} subject={SUBJECT} locale="en" text={TEXT} reasons={REASONS} reserve />,
    );
    await waitFor(() => expect(api.eligibility).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByRole('region')).toBeNull();
    // the reserved slot stays (no layout shift) and is invisible to assistive technology
    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
  });

  it('answers a positive tap at once with the signed prompt and a scrubbed route, then confirms in place', async () => {
    const api = fakeApi();
    render(<FeedbackWhisper api={api} subject={SUBJECT} locale="en" text={TEXT} reasons={REASONS} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Spot on' }));
    expect(api.submit).toHaveBeenCalledExactlyOnceWith({
      prompt: TOKEN,
      sentiment: 'UP',
      route: '/en/app/matches',
    });
    const ack = await screen.findByRole('status');
    expect(ack.textContent).toContain('Saved');
    await waitFor(() => expect(document.activeElement).toBe(ack));
  });

  it('scrubs a caller-supplied route too: a capability, query or fragment never leaves (MED-2)', async () => {
    const api = fakeApi();
    render(
      <FeedbackWhisper
        api={api}
        subject={SUBJECT}
        locale="en"
        text={TEXT}
        reasons={REASONS}
        route="/p/9f8e7d6c5b4a39281706f5e4d3c2b1a0?x=1#t=y"
      />,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Spot on' }));
    expect(api.submit.mock.calls[0]?.[0]).toMatchObject({ route: '/p/[REDACTED]' });
  });

  it('opens Layer 2 on a negative tap and sends the chosen reasons and note', async () => {
    const api = fakeApi();
    render(<FeedbackWhisper api={api} subject={SUBJECT} locale="en" text={TEXT} reasons={REASONS} />);
    const negative = await screen.findByRole('button', { name: 'Something off' });
    await userEvent.click(negative);
    expect(negative.getAttribute('aria-expanded')).toBe('true');
    const budget = screen.getByRole('button', { name: 'Budget', pressed: false });
    expect(document.activeElement).toBe(budget);
    await userEvent.click(budget);
    await userEvent.type(screen.getByLabelText(BANK['common.pii_hint_student'].en), 'Budget filter ignored');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(api.submit).toHaveBeenCalledExactlyOnceWith({
      prompt: TOKEN,
      sentiment: 'DOWN',
      reason_codes: ['BUDGET_MISMATCH'],
      comment: 'Budget filter ignored',
      route: '/en/app/matches',
    });
    expect((await screen.findByRole('status')).textContent).toContain('Sent');
  });

  it('sends the bare negative answer from "Send without details", whatever was chosen', async () => {
    const api = fakeApi();
    render(<FeedbackWhisper api={api} subject={SUBJECT} locale="en" text={TEXT} reasons={REASONS} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Something off' }));
    await userEvent.click(screen.getByRole('button', { name: 'Major' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send without details' }));
    expect(api.submit).toHaveBeenCalledExactlyOnceWith({
      prompt: TOKEN,
      sentiment: 'DOWN',
      route: '/en/app/matches',
    });
  });

  it('dismisses with the prompt from the close button and from Escape, and Escape first collapses Layer 2', async () => {
    const api = fakeApi();
    render(<FeedbackWhisper api={api} subject={SUBJECT} locale="az" text={TEXT} reasons={REASONS} />);
    const negative = await screen.findByRole('button', { name: 'Something off' });
    await userEvent.click(negative);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: 'Budget' })).toBeNull();
    expect(document.activeElement).toBe(negative);
    expect(api.dismiss).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(api.dismiss).toHaveBeenCalledExactlyOnceWith({ prompt: TOKEN });
    expect(screen.queryByRole('region')).toBeNull();
    cleanup();

    const again = fakeApi();
    render(<FeedbackWhisper api={again} subject={SUBJECT} locale="az" text={TEXT} reasons={REASONS} />);
    await userEvent.click(await screen.findByRole('button', { name: 'İndi yox' }));
    expect(again.dismiss).toHaveBeenCalledExactlyOnceWith({ prompt: TOKEN });
    expect(again.submit).not.toHaveBeenCalled();
  });

  it('shows a retryable error when the answer cannot be sent, and resends the same answer', async () => {
    const api = fakeApi();
    api.submit.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    render(<FeedbackWhisper api={api} subject={SUBJECT} locale="ru" text={TEXT} reasons={REASONS} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Spot on' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Не удалось отправить');
    await userEvent.click(screen.getByRole('button', { name: 'Попробовать снова' }));
    expect(api.submit).toHaveBeenCalledTimes(2);
    expect(api.submit.mock.calls[1]?.[0]).toMatchObject({ prompt: TOKEN, sentiment: 'UP' });
    expect(await screen.findByRole('status')).toBeTruthy();
  });

  it('offers chips but no free text on the Obsidian voice wrap-up (mockup surface 03)', async () => {
    const api = fakeApi();
    render(
      <FeedbackWhisper
        api={api}
        subject={SUBJECT}
        locale="en"
        text={TEXT}
        reasons={REASONS}
        tone="obsidian"
      />,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Something off' }));
    expect(screen.getByRole('button', { name: 'Budget' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('whisperApi over api-client', () => {
  it('posts to the three U-3 routes and trusts an eligibility answer only with a real prompt token', async () => {
    const calls: [string, RequestInit][] = [];
    // api-client always calls fetch with the absolute URL string
    const fetchImpl = vi.fn((input: string, init?: RequestInit) => {
      calls.push([input, init ?? {}]);
      const body = input.endsWith('/eligibility') ? JSON.stringify(eligible) : '';
      return Promise.resolve(
        new Response(body === '' ? null : body, {
          status: body === '' ? 204 : 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    const api = whisperApi(createApiClient({ fetch: fetchImpl as unknown as typeof fetch }));
    await expect(api.eligibility(SUBJECT, new AbortController().signal)).resolves.toEqual(eligible);
    await api.submit({ prompt: TOKEN, sentiment: 'UP' });
    await api.dismiss({ prompt: TOKEN });
    expect(calls.map(([url, init]) => [url, init.method])).toEqual([
      [`${location.origin}/api/v1/feedback/eligibility`, 'POST'],
      [`${location.origin}/api/v1/feedback`, 'POST'],
      [`${location.origin}/api/v1/feedback/dismiss`, 'POST'],
    ]);
    expect(parseEligibility({ eligible: true, prompt: { token: 'short' } })).toMatchObject({
      eligible: false,
    });
    expect(parseEligibility('nonsense')).toMatchObject({ eligible: false, prompt: null });
  });
});

describe('Parent Post-Checkout Pulse (docs/11 S3)', () => {
  function parentFetch(
    answer: () => Response = () =>
      new Response(JSON.stringify({ id: 'f1' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
  ) {
    const calls: { url: string; body: unknown }[] = [];
    const impl = vi.fn((input: string, init?: RequestInit) => {
      calls.push({ url: input, body: JSON.parse(init?.body as string) as unknown });
      return Promise.resolve(input.endsWith('/start') ? new Response(null, { status: 204 }) : answer());
    });
    const api = parentPulseApi(
      createApiClient({ fetch: impl as unknown as typeof fetch }),
      () => 'pay-link-capability-token-0001',
    );
    return { api, calls };
  }

  it('asks in the verbatim parent register and answers "clear" at once: start the pm_pfb cookie, then spend it', async () => {
    const { api, calls } = parentFetch();
    render(<ParentPulse api={api} locale="az" />);
    expect(screen.getByText('Ödəniş prosesi və şərtlər Sizin üçün tam aydın oldu?')).toBeTruthy();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Tam aydın',
      'Sualım qaldı',
      'Çətinlik yaşadım',
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Tam aydın' }));
    expect((await screen.findByRole('status')).textContent).toContain('təşəkkür');
    expect(calls).toEqual([
      {
        url: `${location.origin}/api/v1/feedback/parent/start`,
        body: { token: 'pay-link-capability-token-0001' },
      },
      { url: `${location.origin}/api/v1/feedback/parent`, body: { sentiment: 'UP' } },
    ]);
  });

  it('collects chips and a note for "Hit an issue" (fee chips share one code) and never uses Ember', async () => {
    const { api, calls } = parentFetch();
    const { container } = render(<ParentPulse api={api} locale="en" />);
    await userEvent.click(screen.getByRole('button', { name: 'Hit an issue' }));
    await userEvent.click(screen.getByRole('button', { name: 'Official uni fees' }));
    await userEvent.click(screen.getByRole('button', { name: 'VAT / EU invoice' }));
    await userEvent.click(screen.getByRole('button', { name: 'Card / 3DS2' }));
    await userEvent.type(screen.getByLabelText(BANK['common.pii_hint_parent'].en), '3DS took long');
    expect(container.querySelector('[data-cta="primary"]')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('status');
    expect(calls[1]?.body).toEqual({
      sentiment: 'DOWN',
      reason_codes: ['VAT_OR_FEE_UNCLEAR', 'CARD_3DS_FRICTION'],
      comment: '3DS took long',
    });
  });

  it('shows the calm used-link message on a 410 replay', async () => {
    const { api } = parentFetch(
      () =>
        new Response(JSON.stringify({ code: 'LINK_GONE', status: 410 }), {
          status: 410,
          headers: { 'content-type': 'application/problem+json' },
        }),
    );
    render(<ParentPulse api={api} locale="ru" />);
    await userEvent.click(screen.getByRole('button', { name: 'Всё понятно' }));
    expect((await screen.findByRole('status')).textContent).toContain('уже была использована');
  });

  it('keeps the answer open with an alert when sending fails for another reason', async () => {
    const { api, calls } = parentFetch(() => new Response('', { status: 500 }));
    render(<ParentPulse api={api} locale="en" />);
    await userEvent.click(screen.getByRole('button', { name: 'Have a question' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not send');
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    expect(calls.at(-1)?.body).toEqual({ sentiment: 'NEUTRAL' });
  });
});

describe('brand guardrails in the stylesheets', () => {
  it('spend zero Ember on any feedback control (docs/11 ADR-11.1, ENG-T7 1.1)', () => {
    const dir = join(import.meta.dirname, '../src');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.css')))
      expect(readFileSync(join(dir, file), 'utf8'), file).not.toMatch(/--color-ember-/);
  });
});
