import { createApiClient } from '@prometheus/api-client';
import { copyString } from '@prometheus/copy/strings';
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UI } from '../src/content/ui.js';
import { MuteView } from '../src/islands/MuteView.js';
import { UnsubscribeView } from '../src/islands/UnsubscribeView.js';

const TOKEN = 'eyJhIjoiYXBwIiwiZSI6MX0.c2lnbmF0dXJl';
type Call = [string, RequestInit];

function api(...answers: (Response | Error)[]) {
  const calls: Call[] = [];
  const impl = vi.fn((url: string, init: RequestInit) => {
    calls.push([url, init]);
    const next = answers.shift() ?? new Response(null, { status: 500 });
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  return { client: createApiClient({ fetch: impl as unknown as typeof fetch, retryDelaysMs: [] }), calls };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const at = (hash: string) => history.replaceState(null, '', `/en/page/${hash}`);

afterEach(() => {
  cleanup();
  at('');
});

describe('UnsubscribeView (POST /api/v1/public/unsubscribe/:token)', () => {
  it('posts nothing until the tap, then shows COPY-U1 msg.marketing_unsubscribed verbatim', async () => {
    at(`#u=${TOKEN}`);
    const { client, calls } = api(json(200, { unsubscribed: true }));
    render(<UnsubscribeView locale="en" client={client} />);
    expect(location.hash).toBe(''); // scrubbed on mount
    expect(calls).toHaveLength(0); // a script-running link scanner never acts
    await userEvent.click(screen.getByRole('button', { name: UI.en.unsubscribe.action }));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(
        copyString('en', 'msg.marketing_unsubscribed'),
      ),
    );
    expect(calls).toHaveLength(1);
    const sent = new URL(calls[0]?.[0] ?? '').pathname.split('/');
    expect(sent.slice(0, -1).join('/')).toBe('/api/v1/public/unsubscribe');
    expect(sent.at(-1)).toBe(TOKEN);
    expect(calls[0]?.[1].method).toBe('POST');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the invalid-link message on the uniform 404', async () => {
    at(`#u=${TOKEN}`);
    const { client } = api(json(404, { code: 'NOT_FOUND', status: 404 }));
    render(<UnsubscribeView locale="az" client={client} />);
    await userEvent.click(screen.getByRole('button', { name: UI.az.unsubscribe.action }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(UI.az.unsubscribe.invalid));
  });

  it('keeps the action and offers it again after a transport failure', async () => {
    at(`#u=${TOKEN}`);
    const { client, calls } = api(new TypeError('offline'), json(200, { unsubscribed: true }));
    render(<UnsubscribeView locale="ru" client={client} />);
    await userEvent.click(screen.getByRole('button', { name: UI.ru.unsubscribe.action }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: UI.ru.unsubscribe.action }));
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(calls).toHaveLength(2);
  });

  it('explains an incomplete link and offers no action', () => {
    at('');
    render(<UnsubscribeView locale="en" client={api().client} />);
    expect(screen.getByRole('status').textContent).toContain(UI.en.unsubscribe.incomplete);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('MuteView (POST /api/v1/public/reminders/mute)', () => {
  it.each([
    ['msg.portal_mute.accepted', 'ACCEPTED'],
    ['msg.portal_mute.rejected', 'REJECTED'],
    ['msg.portal_mute.just_mute', 'STILL_WAITING'],
  ] as const)('one tap on %s posts {token, outcome: %s}', async (key, outcome) => {
    at(`#m=${TOKEN}`);
    const { client, calls } = api(json(200, { muted: true }));
    render(<MuteView locale="en" client={client} />);
    expect(screen.getByRole('group', { name: copyString('en', 'msg.portal_mute.prompt') })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: copyString('en', key) }));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(copyString('en', 'msg.portal_mute.confirmed')),
    );
    expect(new URL(calls[0]?.[0] ?? '').pathname).toBe('/api/v1/public/reminders/mute');
    expect(JSON.parse(calls[0]?.[1].body as string)).toEqual({ token: TOKEN, outcome });
  });

  it('refuses a malformed token without a request', () => {
    at('#m=not-a-token');
    const { client, calls } = api();
    render(<MuteView locale="ru" client={client} />);
    expect(screen.getByRole('alert').textContent).toContain(UI.ru.mute.invalid);
    expect(calls).toHaveLength(0);
  });

  it('shows the localized rate-limit message on 429 and keeps the choices', async () => {
    at(`#m=${TOKEN}`);
    const { client } = api(json(429, { code: 'RATE_LIMITED', status: 429 }));
    render(<MuteView locale="en" client={client} />);
    await userEvent.click(screen.getByRole('button', { name: copyString('en', 'msg.portal_mute.rejected') }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Too many attempts'));
    expect(screen.getAllByRole('button')).toHaveLength(3);
  });
});
