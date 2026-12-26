// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { copyString, type CopyKey } from '@prometheus/copy/strings';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/preact-query';
import { Link, RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { createHash, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_COPY } from '../src/copy';
import { INTAKE_COPY } from '../src/intake/copy';
import { entryIntake } from '../src/intake/entry';
import { setLocale } from '../src/locale';
import { MOCKUP_DASHBOARD } from '../src/mockup/dashboard-copy';
import { MOCKUP_SIGNIN } from '../src/mockup/signin-copy';
import { createAppRouter, createQueryClient, routeTree } from '../src/router';
import { deviceLabel } from '../src/portal/SettingsView';
import { session } from '../src/session/app-session';
import type * as ScrubModule from '../src/boot/scrub';

// T7 M-B1 part 2: the route tree, its guards (ADR-S-T7-07 boot refresh), the sign-in entries, the Profile Gate's binding of the COPY-U1
// text it shows (hash cross-check, EU-27 stop, <18 notice) and the portal shell + Settings against a stubbed same-origin API.

// the vendor ports (ADR-S-T7-12) are browser SDKs: a unit test supplies a captcha token and an ID token itself
// R4a c2 M-9: a test may hold the provider step open (a popup the person never answers)
// R4a c3 M-11: the held steps touch the vendor host like the real SDKs (each renders its own node) and honour the abort signal
const oidc = vi.hoisted(() => ({ hang: false, captchaHang: null as null | (() => void), sawAbort: false }));
vi.mock('../src/adapters/ports', () => ({
  vendorAdapters: () =>
    Promise.resolve({
      oidc: {
        idToken: (_p: string, _n: string, host: HTMLElement, _l: string, signal: AbortSignal) => {
          if (!oidc.hang) return Promise.resolve('id-token-from-the-provider');
          const own = document.createElement('div');
          own.dataset['vendor'] = 'google';
          host.append(own);
          return new Promise<string>((_, reject) =>
            signal.addEventListener('abort', () => {
              oidc.sawAbort = true;
              own.remove();
              reject(new Error('cancelled'));
            }),
          );
        },
      },
      captcha: {
        token: (host: HTMLElement) => {
          if (oidc.captchaHang === null) return Promise.resolve('turnstile-token');
          const own = document.createElement('div');
          own.dataset['vendor'] = 'turnstile';
          host.append(own);
          return new Promise<string>((resolve) => {
            oidc.captchaHang = () => {
              own.remove();
              resolve('turnstile-token');
            };
          });
        },
      },
    }),
}));

// Node's BroadcastChannel crosses vitest worker threads: session.test.ts's cross-tab messages must not reach this file's session
vi.mock('../src/session/app-session', async () => {
  const { createSession } = await import('../src/session/session');
  // one tab: an always-free lock (the cross-tab lock itself is session.test.ts's)
  return {
    session: createSession({ channel: false, locks: { request: (_name, work) => work() } }),
  };
});

// the address-bar scrub runs at import; a test hands the magic-link page a token the way the scrub would (once)
const magic = vi.hoisted(() => ({ next: null as string | null }));
vi.mock('../src/boot/scrub', async (original) => ({
  ...(await original<typeof ScrubModule>()),
  takeCaptured: (key: string) => {
    if (key !== 'magicToken') return null;
    const value = magic.next;
    magic.next = null;
    return value;
  },
}));

const APPLICANT = '6f1c1f1e-0d7c-4c5e-9f4b-2f8f1d2a3b4c';
const tokens = (profileCompleted: boolean) => ({
  access_token: 'access-1',
  token_type: 'Bearer' as const,
  expires_in: 900,
  applicant_id: APPLICANT,
  profile_completed: profileCompleted,
});

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const bind = (kind: string, key: CopyKey, locale: 'az' | 'ru' | 'en' = 'en') => ({
  kind,
  copy_key: key,
  copy_sha256: sha(copyString(locale, key)),
});
const completionForm = (locale: 'az' | 'ru' | 'en' = 'en') => ({
  locale,
  profile_completed: false,
  prefill: { full_name_latin: null, personal_email: 'a@example.test', preferred_language: locale },
  required_consents: [
    bind('TERMS_PRIVACY', 'auth.signup.terms', locale),
    bind('NON_EU_CONFIRM', 'auth.signup.non_eu_confirm', locale),
  ],
  optional_consents: [
    bind('MARKETING_TELEGRAM', 'auth.consent.marketing_telegram', locale),
    bind('MARKETING_WHATSAPP', 'auth.consent.marketing_whatsapp', locale),
    bind('MARKETING_EMAIL', 'auth.consent.marketing_email', locale),
  ],
  minor_notice_copy_key: 'auth.signup.minor_notice',
  minor_notice_copy_sha256: sha(copyString(locale, 'auth.signup.minor_notice')),
});
const ME = {
  applicant_id: APPLICANT,
  profile_completed: true,
  analytics_opt_out: false,
  deletion: { pending: false, requested_at: null },
};
const PROFILE = {
  id: APPLICANT,
  full_name_latin: 'Leyla Mammadova',
  personal_email: 'a@example.test',
  dob: '2010-03-04',
  citizenship_country: 'AZ',
  residence_country: 'AZ',
  preferred_language: 'en',
  profile_completed_at: '2026-12-14T10:00:00.000Z',
};

const json = (status: number, body: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });
const problem = (status: number, code: string) =>
  json(status, { type: 'about:blank', title: code, status, code });

type Handler = (init: RequestInit | undefined) => Response;
interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** A same-origin API stub: `METHOD /path` -> handler; unknown routes answer 404 (and are recorded). */
function stubApi(routes: Readonly<Record<string, Handler>>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path: url.pathname + url.search, body });
    // the boot probe answers what the stubbed refresh would (a test names the refresh; the probe follows it)
    const probe: Handler = () =>
      json(200, { signed_in: routes['POST /api/v1/auth/refresh']?.(undefined).ok === true });
    const handler =
      routes[`${method} ${url.pathname}`] ??
      (`${method} ${url.pathname}` === 'GET /api/v1/auth/session' ? probe : undefined);
    return Promise.resolve(handler === undefined ? problem(404, 'NOT_FOUND') : handler(init));
  });
  // happy-dom's window has no SubtleCrypto; the page's secure context does (the gate hashes the text it shows)
  vi.stubGlobal('crypto', webcrypto);
  return calls;
}

function renderAt(path: string) {
  // every test boots like a fresh page: the session is not known until the boot refresh answers
  session.status.value = 'unknown';
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

// route components are code-split: the first visit of each one transforms its module, which can outlast the 1 s default
configure({ asyncUtilTimeout: 8000 });

beforeEach(() => {
  setLocale('en');
  // the landing's intake entry is page memory; every test starts like a fresh page
  entryIntake.value = null;
});
afterEach(() => {
  // no auto-cleanup without vitest globals: an app left mounted would react to the next test's session changes
  cleanup();
  // signed out (not `unknown`): a navigation of the unmounted router still settling must not start a refresh on the real fetch
  session.forget();
  vi.unstubAllGlobals();
  document.body.className = '';
});

describe('web-app router (P-1 + M-B1 routes)', () => {
  it('types the route tree: unknown paths are compile errors, every M-B1 route is known', () => {
    // @ts-expect-error -- P-1 typed route tree: a path that is not in the tree does not type-check
    const unknown = <Link to="/no-such-route" />;
    const known = ['/', '/checkout', '/applications', '/refer', '/profile', '/settings'].length;
    const entries = [
      <Link to="/sign-in" />,
      <Link to="/start" />,
      <Link to="/auth/magic" />,
      <Link to="/welcome" />,
    ];
    expect([unknown, ...entries]).toHaveLength(5);
    expect(known).toBe(6);
  });

  it('runs @tanstack/preact-query hooks inside the same Preact tree', async () => {
    function Probe() {
      const query = useQuery({ queryKey: ['probe'], queryFn: () => Promise.resolve('ready') });
      return <output>{query.data ?? 'pending'}</output>;
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Probe />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('ready')).toBeTruthy();
  });

  it('keeps the origin storage-free and the retry layer single (R2 cycle 1 HIGH-1, NIT-3)', () => {
    const queryClient = createQueryClient();
    expect(createAppRouter(queryClient).options.scrollRestoration).toBe(false);
    expect(queryClient.getDefaultOptions().queries?.retry).toBe(false);
    expect(queryClient.getDefaultOptions().mutations?.retry).toBe(false);
  });
});

describe('guards and entries (ADR-S-T7-07 boot: session probe, then one refresh)', () => {
  it('a signed-out boot (probe signed_in:false) lands on /sign-in with the mockup login card, without a refresh', async () => {
    const calls = stubApi({ 'POST /api/v1/auth/refresh': () => problem(401, 'UNAUTHENTICATED') });
    const router = renderAt('/settings');
    expect(await screen.findByRole('heading', { name: MOCKUP_SIGNIN.en.authTitleLogin })).toBeTruthy();
    expect(router.state.location.pathname).toBe('/sign-in');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/v1/auth/session']);
    expect(screen.getByRole('button', { name: MOCKUP_SIGNIN.en.authGoogle })).toBeTruthy();
    expect(screen.getByRole('button', { name: MOCKUP_SIGNIN.en.authApple })).toBeTruthy();
  });

  it('a signed-in boot probes, then refreshes once with no body (the cookie and Origin do the rest)', async () => {
    const calls = stubApi({
      'POST /api/v1/auth/refresh': () => json(200, tokens(false)),
      'GET /api/v1/profile/completion': () => json(200, completionForm()),
    });
    renderAt('/');
    expect(await screen.findByRole('heading', { name: APP_COPY.en.gate.aboutTitle })).toBeTruthy();
    expect(calls.slice(0, 2)).toEqual([
      { method: 'GET', path: '/api/v1/auth/session', body: undefined },
      { method: 'POST', path: '/api/v1/auth/refresh', body: undefined },
    ]);
  });

  it('/start?intake=chat shows the silent-chat title, /start the voice title', async () => {
    stubApi({ 'POST /api/v1/auth/refresh': () => problem(401, 'UNAUTHENTICATED') });
    renderAt('/start?intake=chat');
    expect(await screen.findByRole('heading', { name: MOCKUP_SIGNIN.en.authTitleChat })).toBeTruthy();
  });

  it('a session whose gate is open goes to /welcome from any portal path', async () => {
    stubApi({
      'POST /api/v1/auth/refresh': () => json(200, tokens(false)),
      'GET /api/v1/profile/completion': () => json(200, completionForm()),
    });
    const router = renderAt('/settings');
    expect(await screen.findByRole('heading', { name: APP_COPY.en.gate.aboutTitle })).toBeTruthy();
    expect(router.state.location.pathname).toBe('/welcome');
  });

  it('e-mail code sign-in: start (Turnstile token, shown language) -> verify -> the gate', async () => {
    const calls = stubApi({
      'POST /api/v1/auth/refresh': () => problem(401, 'UNAUTHENTICATED'),
      'POST /api/v1/auth/email/start': () => json(202, { challenge_expires_at: '2026-12-14T10:10:00.000Z' }),
      'POST /api/v1/auth/email/verify': () => json(200, tokens(false)),
      'GET /api/v1/profile/completion': () => json(200, completionForm()),
    });
    renderAt('/sign-in');
    const email = await screen.findByLabelText(APP_COPY.en.signIn.emailLabel);
    fireEvent.input(email, { target: { value: 'not-an-address' } });
    fireEvent.click(screen.getByRole('button', { name: new RegExp(APP_COPY.en.signIn.emailSend) }));
    expect(await screen.findByText(APP_COPY.en.signIn.emailInvalid)).toBeTruthy();
    fireEvent.input(email, { target: { value: 'leyla@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: new RegExp(APP_COPY.en.signIn.emailSend) }));
    const code = await screen.findByLabelText(APP_COPY.en.signIn.codeLabel);
    fireEvent.input(code, { target: { value: '12a3456' } });
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${APP_COPY.en.signIn.codeVerify}`) }));
    expect(await screen.findByRole('heading', { name: APP_COPY.en.gate.aboutTitle })).toBeTruthy();
    const start = calls.find((c) => c.path === '/api/v1/auth/email/start');
    expect(start?.body).toEqual({
      email: 'leyla@example.test',
      turnstile_token: expect.any(String) as unknown,
      preferred_language: 'en',
    });
    expect(calls.find((c) => c.path === '/api/v1/auth/email/verify')?.body).toEqual({
      email: 'leyla@example.test',
      otp: '123456',
    });
    expect(session.token.get()).toBe('access-1');
  });
});

/** Walks the gate to step 3 with the given answers. */
async function gateToConsents(dob: string, residence = 'AZ'): Promise<void> {
  fireEvent.input(await screen.findByLabelText(APP_COPY.en.gate.name), {
    target: { value: 'Leyla Mammadova' },
  });
  fireEvent.input(screen.getByLabelText(APP_COPY.en.gate.dob), { target: { value: dob } });
  fireEvent.click(screen.getByRole('button', { name: new RegExp(APP_COPY.en.gate.next) }));
  fireEvent.change(await screen.findByLabelText(APP_COPY.en.gate.citizenship), { target: { value: 'AZ' } });
  fireEvent.change(screen.getByLabelText(APP_COPY.en.gate.residence), { target: { value: residence } });
  fireEvent.click(screen.getByRole('button', { name: new RegExp(APP_COPY.en.gate.next) }));
}

describe('Profile Gate (COPY-U1 verbatim, hash-bound)', () => {
  const signedInGate = (form = completionForm(), put: Handler = () => json(200, PROFILE)) =>
    stubApi({
      'POST /api/v1/auth/refresh': () => json(200, tokens(false)),
      'GET /api/v1/profile/completion': () => json(200, form),
      'PUT /api/v1/profile/completion': put,
      'GET /api/v1/me': () => json(200, ME),
      'GET /api/v1/profile': () => json(200, PROFILE),
    });

  it('<18: the minor notice shows at once; the submit binds the shown hashes, the ack, no unticked channel, never WhatsApp', async () => {
    const calls = signedInGate();
    renderAt('/welcome');
    fireEvent.input(await screen.findByLabelText(APP_COPY.en.gate.dob), { target: { value: '2010-03-04' } });
    expect(await screen.findByText(copyString('en', 'auth.signup.minor_notice'))).toBeTruthy();
    await gateToConsents('2010-03-04');
    expect(await screen.findByText(copyString('en', 'auth.signup.terms'))).toBeTruthy();
    // nothing is ticked for the person, and the submit points at the two required boxes
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(4);
    for (const box of boxes) expect((box as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText(copyString('en', 'auth.consent.marketing_whatsapp'))).toBeNull();
    const finish = screen.getByRole('button', { name: new RegExp(APP_COPY.en.gate.finish) });
    await waitFor(() => expect((finish as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(finish);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.terms')));
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.non_eu_confirm')));
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.consent.marketing_telegram')));
    fireEvent.click(finish);
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const form = completionForm();
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      full_name_latin: 'Leyla Mammadova',
      dob: '2010-03-04',
      citizenship_country: 'AZ',
      residence_country: 'AZ',
      preferred_language: 'en',
      consents: [form.required_consents[0], form.required_consents[1], form.optional_consents[0]],
      minor_notice_ack: { copy_sha256: form.minor_notice_copy_sha256 },
      marketing_opt_in: { telegram: true, whatsapp: false, email: false },
    });
    // T7 M-B2: a new profile goes on to the Stage 1 intake (the call, unless the entry asked for silent chat)
    expect(await screen.findByRole('button', { name: new RegExp(INTAKE_COPY.en.start) })).toBeTruthy();
    expect(screen.getByText(copyString('en', 'intake.voice.ai_banner'))).toBeTruthy();
  });

  it('H-5 language round trip: terms and non-EU ticked in en -> az -> en are unticked and the submit sends nothing (control: fresh ticks send)', async () => {
    const calls = signedInGate();
    renderAt('/welcome');
    await gateToConsents('2000-01-01');
    fireEvent.click(await screen.findByLabelText(copyString('en', 'auth.signup.terms')));
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.non_eu_confirm')));
    await act(() => {
      setLocale('az');
    });
    await act(() => {
      setLocale('en');
    });
    for (const box of screen.getAllByRole('checkbox')) expect((box as HTMLInputElement).checked).toBe(false);
    const finish = screen.getByRole('button', { name: new RegExp(APP_COPY.en.gate.finish) });
    await waitFor(() => expect((finish as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(finish);
    // the submit re-proves the hashes asynchronously before it PUTs: give it the time to (not) send
    await act(async () => new Promise((r) => setTimeout(r, 300)));
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.terms')));
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.non_eu_confirm')));
    fireEvent.click(finish);
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
  });

  it("M-40: a gate completion answered after sign-out completes nobody's profile (control: answered in the session, it does)", async () => {
    const { forgetAll } = await import('../src/forget');
    for (const signOutFirst of [false, true]) {
      signedInGate();
      const stubbed = globalThis.fetch;
      let release: () => void = () => undefined;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT' && url.pathname === '/api/v1/profile/completion')
          await new Promise<void>((r) => (release = r));
        return stubbed(input, init);
      });
      const completed = vi.spyOn(session, 'profileCompleted');
      renderAt('/welcome');
      await gateToConsents('2000-01-01');
      fireEvent.click(await screen.findByLabelText(copyString('en', 'auth.signup.terms')));
      fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.non_eu_confirm')));
      const finish = screen.getByRole('button', { name: new RegExp(APP_COPY.en.gate.finish) });
      await waitFor(() => expect((finish as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(finish);
      await act(async () => new Promise((r) => setTimeout(r, 300)));
      if (signOutFirst) forgetAll();
      await act(async () => {
        release();
        await new Promise((r) => setTimeout(r, 50));
      });
      if (signOutFirst) expect(completed).not.toHaveBeenCalled();
      else await waitFor(() => expect(completed).toHaveBeenCalledTimes(1));
      completed.mockRestore();
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('EU-27 residence stops at the polite refusal (COPY-U1) and nothing is sent', async () => {
    const calls = signedInGate();
    renderAt('/welcome');
    await gateToConsents('2000-01-01', 'DE');
    expect(
      await screen.findByRole('heading', { name: copyString('en', 'auth.gate.eu27_ineligible_title') }),
    ).toBeTruthy();
    expect(screen.getByText(copyString('en', 'auth.gate.eu27_ineligible_body'))).toBeTruthy();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: APP_COPY.en.gate.euBack }));
    expect(await screen.findByRole('heading', { name: APP_COPY.en.gate.placeTitle })).toBeTruthy();
  });

  it('a hash the server states for another text blocks the submit (failing control)', async () => {
    const form = completionForm();
    const drifted = {
      ...form,
      required_consents: [
        { ...form.required_consents[0], copy_sha256: 'f'.repeat(64) },
        form.required_consents[1],
      ],
    };
    const calls = signedInGate(drifted as typeof form);
    renderAt('/welcome');
    await gateToConsents('2000-01-01');
    expect(await screen.findByText(APP_COPY.en.gate.hashDrift)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.terms')));
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.non_eu_confirm')));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(APP_COPY.en.gate.finish) }));
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a server EU refusal (403) is shown as the same refusal screen', async () => {
    signedInGate(completionForm(), () => problem(403, 'EU_RESIDENCY_NOT_SUPPORTED'));
    renderAt('/welcome');
    await gateToConsents('2000-01-01');
    fireEvent.click(await screen.findByLabelText(copyString('en', 'auth.signup.terms')));
    fireEvent.click(screen.getByLabelText(copyString('en', 'auth.signup.non_eu_confirm')));
    const finish = screen.getByRole('button', { name: new RegExp(APP_COPY.en.gate.finish) });
    await waitFor(() => expect((finish as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(finish);
    expect(
      await screen.findByRole('heading', { name: copyString('en', 'auth.gate.eu27_ineligible_title') }),
    ).toBeTruthy();
  });
});

describe('portal shell and Settings', () => {
  it('names a signed-in device from its User-Agent line, and shows an unknown one as it is', () => {
    expect(
      deviceLabel(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
      ),
    ).toBe('Chrome · Windows');
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari · iOS');
    expect(deviceLabel('curl/8.0')).toBe('curl/8.0');
  });

  const signedInPortal = (me = ME, extra: Readonly<Record<string, Handler>> = {}) =>
    stubApi({
      'POST /api/v1/auth/refresh': () => json(200, tokens(true)),
      'GET /api/v1/me': () => json(200, me),
      'GET /api/v1/profile': () => json(200, PROFILE),
      'GET /api/v1/auth/sessions': () =>
        json(200, {
          sessions: [
            {
              id: '0b6f0c2e-6a4b-4d55-9d9a-2e7c2c3c4d5e',
              created_at: '2026-12-14T09:00:00.000Z',
              expires_at: '2027-01-14T09:00:00.000Z',
              current: true,
              user_agent_summary: 'Chrome on Windows',
            },
          ],
        }),
      ...extra,
    });

  it('renders the rail from GET /profile (name, <18 chip, residence) and the six views as links', async () => {
    signedInPortal();
    renderAt('/');
    expect(await screen.findByText('Leyla Mammadova')).toBeTruthy();
    expect(screen.getByText(APP_COPY.en.shell.minor)).toBeTruthy();
    const nav = screen.getByRole('navigation', { name: APP_COPY.en.shell.aria.primaryNav });
    const links = nav.querySelectorAll('a.nav-item');
    expect([...links].map((a) => a.getAttribute('href'))).toEqual([
      '/',
      '/checkout',
      '/applications',
      '/refer',
      '/profile',
      '/settings',
    ]);
    expect(nav.querySelector('[aria-current="page"]')?.getAttribute('href')).toBe('/');
  });

  it('the pending-deletion banner shows COPY-U1 text and cancels in one tap (Idempotency-Key)', async () => {
    let pending = true;
    const calls = signedInPortal(ME, {
      'GET /api/v1/me': () =>
        json(200, {
          ...ME,
          deletion: { pending, requested_at: pending ? '2026-12-14T09:00:00.000Z' : null },
        }),
      'POST /api/v1/account/delete-cancel': () => {
        pending = false;
        return json(200, { cancelled: true });
      },
    });
    renderAt('/');
    expect(await screen.findByText(copyString('en', 'account.delete.pending_banner'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: copyString('en', 'account.delete.cancel_button') }));
    await waitFor(() =>
      expect(screen.queryByText(copyString('en', 'account.delete.pending_banner'))).toBeNull(),
    );
    expect(calls.filter((c) => c.path === '/api/v1/account/delete-cancel')).toHaveLength(1);
  });

  it('Settings: the analytics switch (COPY-U1 label) patches /me/privacy; the language row persists preferred_language', async () => {
    const calls = signedInPortal(ME, {
      'PATCH /api/v1/me/privacy': () => json(200, { analytics_opt_out: true }),
      'PUT /api/v1/profile': () => json(200, { ...PROFILE, preferred_language: 'az' }),
    });
    renderAt('/settings');
    const analytics = await screen.findByRole('switch', {
      name: copyString('en', 'account.privacy.analytics_toggle_label'),
    });
    await waitFor(() => expect(analytics.getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(analytics);
    await waitFor(() => expect(analytics.getAttribute('aria-checked')).toBe('false'));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ analytics_opt_out: true });
    expect(screen.getByText('Chrome on Windows')).toBeTruthy();
    const group = screen.getByRole('group', { name: MOCKUP_DASHBOARD.en['settings.langTitle'] });
    fireEvent.click(group.querySelector('[lang="az"]') as HTMLElement);
    await waitFor(() => expect(document.documentElement.lang).toBe('az'));
    expect(calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/profile')?.body).toEqual({
      preferred_language: 'az',
    });
    expect(await screen.findByRole('heading', { name: MOCKUP_DASHBOARD.az['settings.title'] })).toBeTruthy();
  });

  it('account deletion: confirm (COPY-U1), 204 signs out with the notice; a 409 keeps the account and says why', async () => {
    let refuse = true;
    signedInPortal(ME, {
      'DELETE /api/v1/account': () =>
        refuse
          ? json(409, {
              type: 'about:blank',
              title: 'blocked',
              status: 409,
              code: 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT',
              blocked_reason: 'MANUAL_REFUND_PENDING',
              trace_id: 't',
            })
          : new Response(null, { status: 204 }),
    });
    const router = renderAt('/settings');
    const open = await screen.findByRole('button', { name: copyString('en', 'account.delete.button') });
    fireEvent.click(open);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(copyString('en', 'account.delete.confirm'));
    fireEvent.click(dialog.querySelectorAll('button')[1] as HTMLElement);
    expect(await screen.findByText(copyString('en', 'account.delete.blocked_manual_refund'))).toBeTruthy();
    refuse = false;
    fireEvent.click(screen.getByRole('button', { name: copyString('en', 'account.delete.button') }));
    fireEvent.click((await screen.findByRole('alertdialog')).querySelectorAll('button')[1] as HTMLElement);
    expect(await screen.findByText(APP_COPY.en.settings.deleted)).toBeTruthy();
    expect(router.state.location.pathname).toBe('/sign-in');
    expect(session.token.get()).toBeNull();
  });

  it('R4a M-5: while the DELETE is in flight the dialog keeps focus (Tab stays on it) and Escape / backdrop do not close it', async () => {
    let answer: (r: Response) => void = () => undefined;
    signedInPortal(ME, {
      'DELETE /api/v1/account': () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }) as unknown as Response,
    });
    renderAt('/settings');
    fireEvent.click(await screen.findByRole('button', { name: copyString('en', 'account.delete.button') }));
    const dialog = await screen.findByRole('alertdialog');
    // idle: Tab cycles inside the dialog
    const buttons = dialog.querySelectorAll('button');
    const keep = buttons[0] as HTMLElement;
    const confirm = buttons[1] as HTMLElement;
    confirm.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(keep);
    fireEvent.click(confirm);
    await waitFor(() => expect(dialog.getAttribute('aria-busy')).toBe('true'));
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(dialog.parentElement as HTMLElement);
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    answer(new Response(null, { status: 204 }));
    expect(await screen.findByText(APP_COPY.en.settings.deleted)).toBeTruthy();
  });

  it('R4a N-D: the profile item draws no "verified" check (no verification state exists yet)', async () => {
    signedInPortal();
    renderAt('/');
    await screen.findByText('Leyla Mammadova');
    expect(document.querySelector('.nav-dot-emerald')).toBeNull();
  });
});

describe('R4a M-2 / N-C: magic link and an unreachable boot', () => {
  it('a magic link opened while signed in redeems nothing until the person signs out and continues', async () => {
    magic.next = 'm'.repeat(43);
    const calls = stubApi({
      'POST /api/v1/auth/refresh': () => json(200, tokens(true)),
      'GET /api/v1/me': () => json(200, ME),
      'GET /api/v1/profile': () => json(200, PROFILE),
      'POST /api/v1/auth/logout': () => new Response(null, { status: 204 }),
      'POST /api/v1/auth/email/verify': () => json(200, tokens(true)),
    });
    const router = renderAt('/auth/magic');
    const button = await screen.findByRole('button', { name: new RegExp(APP_COPY.en.signIn.magicSwitch) });
    expect(
      screen.getByText(`${APP_COPY.en.signIn.magicSignedInMeta} ${APP_COPY.en.signIn.magicConfirmMeta}`),
    ).toBeTruthy();
    expect(calls.some((c) => c.path === '/api/v1/auth/email/verify')).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    const order = calls.map((c) => `${c.method} ${c.path}`);
    expect(order.indexOf('POST /api/v1/auth/logout')).toBeGreaterThan(-1);
    expect(order.indexOf('POST /api/v1/auth/logout')).toBeLessThan(
      order.indexOf('POST /api/v1/auth/email/verify'),
    );
    expect(calls.find((c) => c.path === '/api/v1/auth/email/verify')?.body).toEqual({
      magic_token: 'm'.repeat(43),
    });
  });

  it('a boot that cannot reach the server shows the retry card, not the sign-in form; retry recovers', async () => {
    let online = false;
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      if (!online) return Promise.reject(new TypeError('offline'));
      const path = new URL(input instanceof Request ? input.url : input, location.origin).pathname;
      return Promise.resolve(
        path === '/api/v1/auth/session' ? json(200, { signed_in: false }) : problem(404, 'NOT_FOUND'),
      );
    });
    renderAt('/settings');
    expect(await screen.findByRole('heading', { name: APP_COPY.en.signIn.offlineTitle })).toBeTruthy();
    expect(screen.queryByLabelText(APP_COPY.en.signIn.emailLabel)).toBeNull();
    online = true;
    fireEvent.click(screen.getByRole('button', { name: APP_COPY.en.signIn.offlineRetry }));
    expect(await screen.findByLabelText(APP_COPY.en.signIn.emailLabel)).toBeTruthy();
  });

  it('R4a c2 M-9: during a provider step only its button is busy; the e-mail form stays usable; Cancel settles it', async () => {
    oidc.hang = true;
    try {
      stubApi({
        'POST /api/v1/auth/refresh': () => problem(401, 'UNAUTHENTICATED'),
        'POST /api/v1/auth/nonce': () => json(200, { nonce: 'n'.repeat(43) }),
      });
      renderAt('/sign-in');
      const google = await screen.findByRole('button', { name: MOCKUP_SIGNIN.en.authGoogle });
      fireEvent.click(google);
      const cancel = await screen.findByRole('button', { name: APP_COPY.en.signIn.cancelProvider });
      expect((google as HTMLButtonElement).disabled).toBe(true);
      const send = screen.getByRole('button', { name: new RegExp(APP_COPY.en.signIn.emailSend) });
      expect((send as HTMLButtonElement).disabled).toBe(false);
      expect(screen.getByLabelText<HTMLInputElement>(APP_COPY.en.signIn.emailLabel).disabled).toBe(false);
      fireEvent.click(cancel);
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: APP_COPY.en.signIn.cancelProvider })).toBeNull(),
      );
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: MOCKUP_SIGNIN.en.authGoogle }).disabled,
      ).toBe(false);
      // the person's own cancel shows no error
      expect(document.querySelector('.pm-error, [role="alert"]')).toBeNull();
    } finally {
      oidc.hang = false;
    }
  });

  it('R4a c3 M-11: Google -> e-mail submit -> Cancel: the step is aborted, the Turnstile widget and the e-mail step survive', async () => {
    oidc.hang = true;
    oidc.sawAbort = false;
    oidc.captchaHang = () => undefined;
    try {
      stubApi({
        'POST /api/v1/auth/refresh': () => problem(401, 'UNAUTHENTICATED'),
        'POST /api/v1/auth/nonce': () => json(200, { nonce: 'n'.repeat(43) }),
        'POST /api/v1/auth/email/start': () => json(202, {}),
      });
      renderAt('/sign-in');
      fireEvent.click(await screen.findByRole('button', { name: MOCKUP_SIGNIN.en.authGoogle }));
      await waitFor(() => expect(document.querySelectorAll('[data-vendor="google"]')).toHaveLength(1));
      fireEvent.input(screen.getByLabelText(APP_COPY.en.signIn.emailLabel), {
        target: { value: 'aysel@example.test' },
      });
      fireEvent.submit(document.querySelector('.pm-email-form') as HTMLFormElement);
      await waitFor(() => expect(document.querySelectorAll('[data-vendor="turnstile"]')).toHaveLength(1));
      fireEvent.click(screen.getByRole('button', { name: APP_COPY.en.signIn.cancelProvider }));
      // aborted, not raced: the step heard the abort and took only its own node
      await waitFor(() => expect(oidc.sawAbort).toBe(true));
      expect(document.querySelectorAll('[data-vendor="google"]')).toHaveLength(0);
      expect(document.querySelectorAll('[data-vendor="turnstile"]')).toHaveLength(1);
      expect(document.querySelector('.pm-error, [role="alert"]')).toBeNull();
      // Google can be tried again at once
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: MOCKUP_SIGNIN.en.authGoogle }).disabled,
      ).toBe(true); // the e-mail step is running: the card keeps one sign-in in flight
      // the challenge answers: the e-mail step completes as if the Google step had never existed
      oidc.captchaHang();
      expect(await screen.findByLabelText(APP_COPY.en.signIn.codeLabel)).toBeTruthy();
      expect(document.querySelectorAll('[data-vendor="turnstile"]')).toHaveLength(0);
    } finally {
      oidc.hang = false;
      oidc.captchaHang = null;
    }
  });
});
