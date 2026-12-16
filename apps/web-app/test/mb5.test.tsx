// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { ApiProblemError } from '@prometheus/api-client';
import { ENTRIES, copyString } from '@prometheus/copy/strings';
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { ComponentChildren } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// T7 M-B5: Refer & Earn, Profile, the Scenario A preview, Stage 6 (pack, lock warning, COPY-U1 confirmation, mark submitted), reminders
// and outcome (COPY-U1 mute prompt), Stage 8 archive by user action, the program change (server pricing, verbatim swap_quote_inputs), the
// counselor thread (COPY-U1 disclosure, text-only replies, feedback only with a signed prompt, Telegram hand-off) and the Telegram link.
// Failing controls inline.

type Responder = (method: string, path: string, body: unknown) => unknown;
const calls: { method: string; path: string; body: unknown; options: unknown }[] = [];
let respond: Responder = () => ({});

const record = (method: string) =>
  vi.fn(async (path: string, a?: unknown, b?: unknown) => {
    const body = method === 'GET' || method === 'DELETE' ? undefined : a;
    const options = method === 'GET' || method === 'DELETE' ? a : b;
    calls.push({ method, path, body, options });
    return respond(method, path, body);
  });

vi.mock('../src/session/app-session', () => ({
  session: {
    account: { value: { applicantId: 'a-1' }, subscribe: () => () => undefined },
    status: { value: 'signed_in', peek: () => 'signed_in', subscribe: () => () => undefined },
    token: { get: () => null },
    api: { get: record('GET'), post: record('POST'), put: record('PUT'), patch: record('PATCH') },
  },
}));
vi.mock('@tanstack/react-router', () => ({
  Link: (props: { readonly children?: ComponentChildren }) => <a>{props.children}</a>,
  useNavigate: () => vi.fn(),
}));
// N-AD: the configured document store is the runtime config's `origins.blob` (test/runtime.ts: https://blob.example)
vi.mock('../src/telemetry', () => ({ trackCheckoutStarted: () => undefined, applyPrivacy: () => undefined }));
vi.mock('../src/adapters/payment', () => ({
  paymentUi: async () => ({
    mount: async () => ({
      setLocale: () => undefined,
      validate: async () => ({ ok: true }),
      confirm: async () => ({ kind: 'processing' }),
      reset: () => undefined,
      destroy: () => undefined,
    }),
  }),
}));

beforeEach(async () => {
  calls.length = 0;
  respond = () => ({});
  (await import('../src/forget')).forgetAll();
  (await import('../src/locale')).setLocale('en');
});
afterEach(() => cleanup());

function wrap(children: ComponentChildren) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const $ = (root: ParentNode, selector: string) => root.querySelector<HTMLElement>(selector);
const posts = (path: string | RegExp) =>
  calls.filter(
    (c) => c.method === 'POST' && (typeof path === 'string' ? c.path === path : path.test(c.path)),
  );

const application = (status: string, extra: Record<string, unknown> = {}) => ({
  id: 'app-1',
  status,
  program_id: 'wut:bsc-cs',
  admission_season: '2027-FALL',
  eligibility_verdict: 'ELIGIBLE',
  eligibility_reasons: [],
  blueprint: { documents: [{ requirement_code: 'PASSPORT', phase: 'SUBMISSION' }], minor_consents: [] },
  citations: [],
  checklist: [
    {
      id: 'line-1',
      slot_group_id: '00000000-0000-4000-8000-000000000001',
      requirement_code: 'PASSPORT',
      is_mandatory: true,
      status: 'VALIDATED',
      constraints: {},
      due_at: null,
      document: {
        id: 'd-1',
        mime: 'application/pdf',
        size_bytes: 10,
        sha256: null,
        pades_present: false,
        download_url: null,
        download_expires_at: null,
      },
    },
  ],
  portal_url: 'https://apply.example.edu/portal',
  sends_email_notifications: false,
  swap_locked_at: null,
  portal_reminders_enabled: true,
  submitted_at: null,
  official_deadline_at: '2027-07-15T21:59:00.000Z',
  decision_outcome: null,
  ...extra,
});

describe('links', () => {
  it('only https without credentials becomes a link; a Telegram deep link is exactly t.me/<bot>?start=<token>', async () => {
    const { safeHttpsHref, telegramDeepLink } = await import('../src/links');
    expect(safeHttpsHref('https://apply.example.edu/x')).toBe('https://apply.example.edu/x');
    // failing controls
    expect(safeHttpsHref('javascript:alert(1)')).toBeNull();
    expect(safeHttpsHref('http://apply.example.edu/x')).toBeNull();
    expect(safeHttpsHref('https://u:p@apply.example.edu/')).toBeNull();
    expect(safeHttpsHref(42)).toBeNull();
    const token = 'A'.repeat(43);
    expect(telegramDeepLink(`https://t.me/PrometheusEduBot?start=${token}`, 'PrometheusEduBot')).toContain(
      't.me/PrometheusEduBot',
    );
    expect(
      telegramDeepLink(`https://evil.example/PrometheusEduBot?start=${token}`, 'PrometheusEduBot'),
    ).toBeNull();
    expect(telegramDeepLink(`https://t.me/PrometheusEduBot?start=bad token`, 'PrometheusEduBot')).toBeNull();
    expect(telegramDeepLink('https://t.me/PrometheusEduBot', 'PrometheusEduBot')).toBeNull();
    // ADR-S-T8-04: only the deployment's own bot
    expect(telegramDeepLink(`https://t.me/OtherEduBot?start=${token}`, 'PrometheusEduBot')).toBeNull();
  });
});

describe('Refer & Earn', () => {
  it('server figures in the mockup tiles, the own code with Telegram share, the ledger rows; no code is said, not invented', async () => {
    respond = (_method, path) =>
      path === '/api/v1/account/referrals'
        ? {
            code: 'PRM-ABCDEFGH',
            season_cap_eur_cents: 15_000,
            rewards: [
              {
                id: 'r-1',
                amount_eur_cents: 2000,
                status: 'PENDING_VEST',
                season_code: '2027-FALL',
                earned_at: '2026-12-01T00:00:00.000Z',
                vests_at: '2026-12-04T00:00:00.000Z',
                expires_at: '2027-12-01T00:00:00.000Z',
              },
            ],
          }
        : { available: { swap_credit_eur_cents: 0, promo_credit_eur_cents: 2500 } };
    const { ReferView } = await import('../src/portal/ReferView');
    const view = render(wrap(<ReferView />));
    await waitFor(() => expect($(view.container, '#referUrlCode')?.textContent).toBe('PRM-ABCDEFGH'));
    await waitFor(() => expect($(view.container, '#referAvailable')?.textContent).toBe('€25.00'));
    expect($(view.container, '#referPending')?.textContent).toBe('€20.00');
    expect($(view.container, '#referSeasonCap')?.textContent).toBe('€150.00 / season');
    const share = $(view.container, '#referTelegramBtn') as HTMLAnchorElement;
    expect(share.href).toMatch(/^https:\/\/t\.me\/share\/url\?/);
    expect(share.rel).toBe('noopener noreferrer');
    expect(view.container.textContent?.toLowerCase()).not.toContain('whatsapp');
    expect(view.container.querySelectorAll('.refer-ledger-row')).toHaveLength(1);
    cleanup();
    respond = (_method, path) =>
      path === '/api/v1/account/referrals'
        ? { code: null, season_cap_eur_cents: 15_000, rewards: [] }
        : { available: { swap_credit_eur_cents: 0, promo_credit_eur_cents: 0 } };
    const none = render(wrap(<ReferView />));
    await waitFor(() => expect($(none.container, '#referNoCode')?.textContent).not.toBe('Loading…'));
    expect($(none.container, '#referUrlCode')).toBeNull();
  });
});

describe('Profile', () => {
  it('M-40: a name save answered after sign-out writes nothing into the cache or the view (control: answered in the session, it is saved)', async () => {
    const { forgetAll } = await import('../src/forget');
    const { ProfileView } = await import('../src/portal/ProfileView');
    for (const signOutFirst of [false, true]) {
      forgetAll();
      calls.length = 0;
      let finish: () => void = () => undefined;
      respond = (method, path) =>
        method === 'PUT'
          ? new Promise((r) => {
              finish = () => r({ full_name_latin: 'Name From The Old Session', dob: '2000-01-01' });
            })
          : path === '/api/v1/profile'
            ? { full_name_latin: 'Aysel Mammadova', dob: '2000-01-01', status: 'PROFILE_READY' }
            : {};
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const view = render(
        <QueryClientProvider client={client}>
          <ProfileView />
        </QueryClientProvider>,
      );
      const name = await waitFor<HTMLInputElement>(() => {
        const input = $(view.container, '#profNameInput') as HTMLInputElement;
        expect(input.value).toBe('Aysel Mammadova');
        return input;
      });
      fireEvent.input(name, { target: { value: 'Name From The Old Session' } });
      fireEvent.submit($(view.container, '#profileEditForm') as HTMLElement);
      await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
      if (signOutFirst) forgetAll();
      await act(async () => {
        finish();
        await Promise.resolve();
      });
      const cached = JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      );
      if (signOutFirst) {
        expect(cached).not.toContain('Name From The Old Session');
        expect($(view.container, '#profileSavedStatus')?.textContent ?? '').not.toContain('Saved');
      } else
        await waitFor(() =>
          expect(
            JSON.stringify(
              client
                .getQueryCache()
                .getAll()
                .map((q) => q.state.data),
            ),
          ).toContain('Name From The Old Session'),
        );
      view.unmount();
    }
  });

  it('saves the name with PUT /profile; the minor switch reads the date of birth; academic fields carry no sample values', async () => {
    respond = (method, path, body) =>
      method === 'PUT'
        ? { full_name_latin: (body as { full_name_latin: string }).full_name_latin, dob: '2010-01-01' }
        : path === '/api/v1/profile'
          ? { full_name_latin: 'Aysel Mammadova', dob: '2010-01-01', status: 'PROFILE_READY' }
          : {};
    const { ProfileView } = await import('../src/portal/ProfileView');
    const view = render(wrap(<ProfileView />));
    const name = await waitFor<HTMLInputElement>(() => {
      const input = $(view.container, '#profNameInput') as HTMLInputElement;
      expect(input.value).toBe('Aysel Mammadova');
      return input;
    });
    expect($(view.container, '#profMinorSwitch')?.getAttribute('aria-checked')).toBe('true');
    for (const field of ['degree', 'diploma', 'gpa', 'ielts', 'budget'])
      expect(($(view.container, `#prof-${field}`) as HTMLInputElement).value).toBe('');
    fireEvent.input(name, { target: { value: 'Aysel Mammadli' } });
    fireEvent.submit($(view.container, '#profileEditForm') as HTMLElement);
    await waitFor(() => expect($(view.container, '#profileSavedStatus')?.textContent).toBe('✓ Saved'));
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ full_name_latin: 'Aysel Mammadli' });
  });
});

describe('Applications: Scenario A preview, Stage 6, outcome, Stage 8', () => {
  async function renderApps(apps: readonly unknown[], extra: Responder = () => undefined) {
    respond = (method, path, body) =>
      extra(method, path, body) ??
      (path === '/api/v1/applications'
        ? { applications: apps }
        : path === '/api/v1/matches'
          ? { matches: [] }
          : path.endsWith('/corrections')
            ? { corrections: [] }
            : {});
    const { ApplicationsView } = await import('../src/applications/ApplicationsView');
    const view = render(wrap(<ApplicationsView />));
    await waitFor(() => expect($(view.container, '.app-unlocked-card')).not.toBeNull());
    return view;
  }

  it('the Scenario A button opens the mockup policy modal as a preview: options disabled, the studio line says where the choice happens', async () => {
    const view = await renderApps([application('COLLECTING_DOCS')]);
    const button = $(view.container, '#openScenarioAModalBtn') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    const modal = await waitFor(() => {
      const node = document.getElementById('scenarioAModal');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(($(modal, '#scenarioASwapBtn') as HTMLButtonElement).disabled).toBe(true);
    expect(($(modal, '#scenarioARefundBtn') as HTMLButtonElement).disabled).toBe(true);
    expect($(modal, '#scenarioAStatus')?.hidden).toBe(false);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(document.getElementById('scenarioAModal')).toBeNull());
  });

  it('READY_TO_SUBMIT: the lock warning first; the pack is opened by a click; Mark as submitted needs the COPY-U1 box (never pre-ticked)', async () => {
    const view = await renderApps([application('READY_TO_SUBMIT')], (method, path) =>
      method === 'POST' && path.endsWith('/submission-pack')
        ? {
            application_id: 'app-1',
            swap_locked_at: '2027-01-01T00:00:00.000Z',
            manifest: [
              {
                requirement_code: 'PASSPORT',
                document_id: 'd-1',
                filename: 'PASSPORT-d-1.pdf',
                mime: 'application/pdf',
                size_bytes: 10,
                sha256: null,
                pades_present: false,
                download_url: 'https://blob.example/clean/k?sig=1',
                download_expires_at: new Date(Date.now() + 300_000).toISOString(),
              },
            ],
          }
        : method === 'POST' && path.endsWith('/mark-submitted')
          ? { application_id: 'app-1', status: 'SUBMITTED', submitted_at: '2027-01-02T00:00:00.000Z' }
          : undefined,
    );
    expect($(view.container, '#stage-app-1-lock')).not.toBeNull();
    expect(posts(/submission-pack$/)).toHaveLength(0);
    expect($(view.container, '#stage-app-1-confirm-box')).toBeNull(); // no confirmation before the pack is open
    fireEvent.click($(view.container, '#stage-app-1-pack') as HTMLElement);
    await waitFor(() => expect(view.container.querySelector('.stage-pack-list a')).not.toBeNull());
    const download = view.container.querySelector('.stage-pack-list a') as HTMLAnchorElement;
    expect(download.rel).toBe('noopener noreferrer');
    expect(($(view.container, '#stage-app-1-portal') as HTMLAnchorElement).href).toBe(
      'https://apply.example.edu/portal',
    );
    const box = $(view.container, '#stage-app-1-confirm-box') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(view.container.textContent).toContain(copyString('en', 'stage6.pack.confirm_submitted_checkbox'));
    // failing control: the button does nothing before the box is ticked
    fireEvent.click($(view.container, '#stage-app-1-submitted') as HTMLElement);
    expect(posts(/mark-submitted$/)).toHaveLength(0);
    fireEvent.input($(view.container, '#stage-app-1-ref') as HTMLElement, {
      target: { value: 'WUT-2027-1' },
    });
    fireEvent.click(box);
    fireEvent.click($(view.container, '#stage-app-1-submitted') as HTMLElement);
    await waitFor(() => expect(posts(/mark-submitted$/)).toHaveLength(1));
    // ENG-T7 M-Q 6b: the ticked statement travels bound to the text shown (control: its hash is of THAT language's text)
    expect(posts(/mark-submitted$/)[0]?.body).toEqual({
      confirmation: {
        copy_key: 'stage6.pack.confirm_submitted_checkbox',
        copy_sha256: ENTRIES['stage6.pack.confirm_submitted_checkbox']?.sha256.en,
        locale: 'en',
      },
      external_application_ref: 'WUT-2027-1',
    });
    expect(ENTRIES['stage6.pack.confirm_submitted_checkbox']?.sha256.en).not.toBe(
      ENTRIES['stage6.pack.confirm_submitted_checkbox']?.sha256.az,
    );
    expect((posts(/mark-submitted$/)[0]?.options as { idempotencyKey?: string }).idempotencyKey).toMatch(
      /^[0-9a-f-]{36}$/,
    );
  });

  it('N-AG: a failed mark-submitted re-reads GET /applications, so a lost 2xx shows the server state (control: no re-read before)', async () => {
    const view = await renderApps([application('READY_TO_SUBMIT')], (method, path) => {
      if (method === 'POST' && path.endsWith('/submission-pack'))
        return { application_id: 'app-1', swap_locked_at: '2027-01-01T00:00:00.000Z', manifest: [] };
      if (method === 'POST' && path.endsWith('/mark-submitted'))
        throw new ApiProblemError({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          type: 'x',
          title: 'x',
        } as never);
      return undefined;
    });
    const reads = () => calls.filter((c) => c.method === 'GET' && c.path === '/api/v1/applications').length;
    fireEvent.click($(view.container, '#stage-app-1-pack') as HTMLElement);
    await waitFor(() => expect($(view.container, '#stage-app-1-confirm-box')).not.toBeNull());
    const before = reads();
    fireEvent.click($(view.container, '#stage-app-1-confirm-box') as HTMLElement);
    expect(reads()).toBe(before); // control: a tick reads nothing
    fireEvent.click($(view.container, '#stage-app-1-submitted') as HTMLElement);
    await waitFor(() => expect(posts(/mark-submitted$/)).toHaveLength(1));
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it('H-5 Stage 6 language round trip: ticked in en -> az -> en, the box is unticked and Mark sends nothing (control: a fresh tick sends)', async () => {
    const { setLocale } = await import('../src/locale');
    const view = await renderApps([application('READY_TO_SUBMIT')], (method, path) =>
      method === 'POST' && path.endsWith('/submission-pack')
        ? { application_id: 'app-1', swap_locked_at: '2027-01-01T00:00:00.000Z', manifest: [] }
        : method === 'POST' && path.endsWith('/mark-submitted')
          ? { application_id: 'app-1', status: 'SUBMITTED', submitted_at: '2027-01-02T00:00:00.000Z' }
          : undefined,
    );
    fireEvent.click($(view.container, '#stage-app-1-pack') as HTMLElement);
    await waitFor(() => expect($(view.container, '#stage-app-1-confirm-box')).not.toBeNull());
    fireEvent.click($(view.container, '#stage-app-1-confirm-box') as HTMLElement);
    await act(async () => setLocale('az'));
    await act(async () => setLocale('en'));
    expect(($(view.container, '#stage-app-1-confirm-box') as HTMLInputElement).checked).toBe(false);
    fireEvent.click($(view.container, '#stage-app-1-submitted') as HTMLElement);
    await act(async () => Promise.resolve());
    expect(posts(/mark-submitted$/)).toHaveLength(0);
    fireEvent.click($(view.container, '#stage-app-1-confirm-box') as HTMLElement);
    fireEvent.click($(view.container, '#stage-app-1-submitted') as HTMLElement);
    await waitFor(() => expect(posts(/mark-submitted$/)).toHaveLength(1));
  });

  it('SUBMITTED: the COPY-U1 mute prompt reports an outcome or just mutes; an outcome is confirmed before it is sent', async () => {
    const submitted = application('SUBMITTED', {
      submitted_at: '2027-01-02T00:00:00.000Z',
      swap_locked_at: '2027-01-01T00:00:00.000Z',
    });
    const view = await renderApps([submitted]);
    fireEvent.click($(view.container, '#stage-app-1-mute') as HTMLElement);
    expect(view.container.textContent).toContain(copyString('en', 'msg.portal_mute.prompt'));
    fireEvent.click($(view.container, '#stage-app-1-just-mute') as HTMLElement);
    await waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ portal_reminders_enabled: false });
    const waitlisted = view.container.querySelector<HTMLButtonElement>('[data-outcome="WAITLISTED"]');
    await waitFor(() => expect(waitlisted?.disabled).toBe(false));
    fireEvent.click(waitlisted as HTMLElement);
    expect(posts(/decision$/)).toHaveLength(0); // asked first
    fireEvent.click($(view.container, '#stage-app-1-outcome-yes') as HTMLElement);
    await waitFor(() => expect(posts(/decision$/)).toHaveLength(1));
    expect(posts(/decision$/)[0]?.body).toEqual({ decision_outcome: 'WAITLISTED' });
  });

  it('Stage 8: nothing is requested until the click; the 5-minute link is shown as a link, never fetched', async () => {
    const decided = application('DECISION_RECEIVED', {
      decision_outcome: 'ACCEPTED',
      submitted_at: '2027-01-02T00:00:00.000Z',
    });
    const view = await renderApps([decided], (method, path) =>
      method === 'POST' && path === '/api/v1/handover/archive'
        ? {
            export_id: 'e-1',
            download_url: 'https://blob.example/exports/k?sig=1',
            expires_in: 300,
            size_bytes: 1000,
            entries: 3,
            archive_expires_at: '2027-01-03T00:00:00.000Z',
          }
        : undefined,
    );
    expect(posts('/api/v1/handover/archive')).toHaveLength(0);
    fireEvent.click($(view.container, '#handoverPrepare') as HTMLElement);
    await waitFor(() => expect($(view.container, '#handoverDownload')).not.toBeNull());
    expect(($(view.container, '#handoverDownload') as HTMLAnchorElement).href).toBe(
      'https://blob.example/exports/k?sig=1',
    );
    expect(posts('/api/v1/handover/archive')).toHaveLength(1);
    expect(calls.filter((c) => c.path.includes('blob.example'))).toHaveLength(0);
  });
});

describe('program change', () => {
  it('targets exclude every program already applied to and other seasons', async () => {
    const { swapTargets } = await import('../src/applications/SwapModal');
    const row = (program_id: string, admission_season = '2027-FALL') =>
      ({ match_id: program_id, program_id, admission_season }) as never;
    const out = swapTargets(
      [row('a'), row('b'), row('c', '2028-FALL')],
      [{ program_id: 'a', admission_season: '2027-FALL' }],
      '2027-FALL',
    );
    expect(out.map((r: { program_id: string }) => r.program_id)).toEqual(['b']);
  });

  it('a paid upgrade posts swap_quote_inputs VERBATIM to /cart/quote and shows the server quote; an instant swap shows the server credit', async () => {
    const inputs = {
      kind: 'SWAP_DELTA',
      application_id: '00000000-0000-4000-8000-0000000000aa',
      program_ids: ['b'],
      admission_season: '2027-FALL',
    };
    let paid = true;
    respond = (_method, path, body) => {
      if (path.endsWith('/swap'))
        return paid
          ? { result: 'PAYMENT_REQUIRED', swap_quote_inputs: inputs, delta_eur_cents: 2000 }
          : {
              result: 'SWAPPED',
              swap_kind: 'DOWNGRADE',
              closed_application_id: 'app-1',
              application_id: 'app-2',
              order_item_id: 'i-2',
              new_price_eur_cents: 4500,
              swap_credit_eur_cents: 2000,
            };
      if (path === '/api/v1/cart/quote')
        return {
          quote_id: 'q-swap',
          gross_eur_cents: 2000,
          approx_azn: 38,
          lines: [],
          tier1_kind: 'NONE',
          campaign: null,
          list_subtotal_eur_cents: 2000,
          tier1_discount_eur_cents: 0,
          promo_discount_eur_cents: 0,
          swap_credit_used_eur_cents: 0,
          promo_credit_used_eur_cents: 0,
          vat_block_state: null,
          body,
        };
      if (path === '/api/v1/profile') return { dob: '2000-01-01', full_name_latin: 'A B' };
      return {};
    };
    const { SwapModal } = await import('../src/applications/SwapModal');
    const props = {
      app: application('COLLECTING_DOCS') as never,
      applications: [application('COLLECTING_DOCS')] as never,
      matches: [
        {
          match_id: 'm-b',
          program_id: 'b',
          admission_season: '2027-FALL',
          university_name_en: 'Uni B',
          program_name_en: 'BSc B',
          country_iso2: 'PL',
          pricing_tier_code: 'T3',
        },
      ] as never,
      university: 'Uni A',
      onClose: vi.fn(),
      returnFocus: null,
    };
    render(wrap(<SwapModal {...props} />));
    const radio = document.querySelector<HTMLInputElement>(
      'input[type="radio"][value="b"]',
    ) as HTMLInputElement;
    fireEvent.click(radio);
    fireEvent.click(document.getElementById('swap-app-1-title-confirm') as HTMLElement);
    await waitFor(() => expect(document.getElementById('swapPay')).not.toBeNull());
    expect(posts('/api/v1/cart/quote')[0]?.body).toEqual(inputs);
    expect(document.getElementById('checkoutFeeLedger')).not.toBeNull();
    cleanup();
    paid = false;
    calls.length = 0;
    render(wrap(<SwapModal {...props} />));
    fireEvent.click(document.querySelector('input[type="radio"][value="b"]') as HTMLElement);
    fireEvent.click(document.getElementById('swap-app-1-title-confirm') as HTMLElement);
    await waitFor(() => expect(document.getElementById('swap-app-1-title-done')).not.toBeNull());
    expect(document.getElementById('swap-app-1-title-done')?.textContent).toContain('€20.00');
    expect(posts('/api/v1/cart/quote')).toHaveLength(0);
  });
});

describe('counselor', () => {
  it('the COPY-U1 disclosure is on the first paint; a reply is text only; feedback only with a signed prompt; NEED_HUMAN_HELP -> Telegram', async () => {
    const prompt = 'P'.repeat(60);
    let withPrompt = true;
    respond = (_method, path) =>
      path === '/api/v1/counselor/messages'
        ? {
            reply: '<img src=x onerror=alert(1)> Warsaw accepts it.',
            is_ai_generated: true,
            claim_validator_result: 'PASS',
            ai_disclosure: null,
            human_takeover: false,
            ...(withPrompt
              ? {
                  _feedback_prompt: {
                    token: prompt,
                    subject_type: 'COUNSELOR_REPLY',
                    target_id: 'x',
                    surface_code: 'COUNSELOR',
                    expires_at: '2099-01-01T00:00:00.000Z',
                  },
                }
              : {}),
          }
        : {};
    const { CounselorPanel } = await import('../src/counselor/CounselorPanel');
    const view = render(wrap(<CounselorPanel />));
    expect($(view.container, '#counselorDisclosure')?.textContent).toBe(
      copyString('en', 'msg.counselor_ai_disclosure'),
    );
    const input = $(view.container, '#counselorInput') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Can I apply?' } });
    fireEvent.submit($(view.container, '#counselorForm') as HTMLElement);
    await waitFor(() => expect(view.container.querySelector('.chat-bubble-ai')).not.toBeNull());
    expect(view.container.querySelector('.chat-bubble-ai img')).toBeNull();
    expect(view.container.querySelector('.chat-bubble-ai')?.textContent).toContain('<img');
    const sent = posts('/api/v1/counselor/messages')[0];
    expect(sent?.body).toEqual({ message: 'Can I apply?' });
    expect((sent?.options as { idempotencyKey?: string }).idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    // Layer 2: the human chip opens the Telegram card; Send posts DOWN with the codes and the prompt
    fireEvent.click(view.container.querySelectorAll('.fw-ico-btn')[1] as HTMLElement);
    fireEvent.click(view.container.querySelector('[data-code="NEED_HUMAN_HELP"]') as HTMLElement);
    expect(view.container.querySelector('.human-sla-card')?.textContent?.toLowerCase()).not.toContain(
      'whatsapp',
    );
    fireEvent.click(view.container.querySelector('.fw-drawer-amber > .btn-charcoal-xs') as HTMLElement);
    await waitFor(() => expect(posts('/api/v1/feedback')).toHaveLength(1));
    expect(posts('/api/v1/feedback')[0]?.body).toEqual({
      prompt,
      sentiment: 'DOWN',
      reason_codes: ['NEED_HUMAN_HELP'],
    });
    // failing control: an answer offered without a prompt draws no feedback row
    withPrompt = false;
    fireEvent.input(input, { target: { value: 'Again?' } });
    fireEvent.submit($(view.container, '#counselorForm') as HTMLElement);
    await waitFor(() => expect(view.container.querySelectorAll('.chat-bubble-ai')).toHaveLength(2));
    expect(view.container.querySelectorAll('.chat-fb-row')).toHaveLength(1);
  });

  it('a failed question is retried with the SAME Idempotency-Key (the server answers the stored reply, never a second turn)', async () => {
    let fail = true;
    respond = (_method, path) => {
      if (path !== '/api/v1/counselor/messages') return {};
      if (fail)
        throw new ApiProblemError({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          type: 'x',
          title: 'x',
        } as never);
      return {
        reply: 'ok',
        is_ai_generated: true,
        claim_validator_result: 'PASS',
        ai_disclosure: null,
        human_takeover: false,
      };
    };
    const { ask, thread } = await import('../src/counselor/thread');
    await act(async () => ask('Question'));
    const error = thread.value.find((t) => t.role === 'error');
    expect(error).toBeDefined();
    fail = false;
    if (error?.role !== 'error') throw new Error('no error turn');
    await act(async () => ask(error.question, { id: error.id, key: error.key }));
    const keys = posts('/api/v1/counselor/messages').map(
      (c) => (c.options as { idempotencyKey: string }).idempotencyKey,
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(thread.value.some((t) => t.role === 'error')).toBe(false);
  });
});

describe('M-B5 NITs', () => {
  it('N-AD: a download link is drawn only on the configured store origin (control: any other https host, no store configured)', async () => {
    const { storageHref } = await import('../src/links');
    const store = 'https://blob.example';
    expect(storageHref('https://blob.example/clean/k?sig=1', store)).toBe(
      'https://blob.example/clean/k?sig=1',
    );
    expect(storageHref('https://evil.example/clean/k?sig=1', store)).toBeNull();
    expect(storageHref('https://blob.example.evil/k', store)).toBeNull();
    expect(storageHref('http://blob.example/k', store)).toBeNull();
    expect(storageHref('https://u:p@blob.example/k', store)).toBeNull();
    expect(storageHref('https://blob.example/k', null)).toBeNull();
  });

  it('N-AA: the upload-link notice is forgotten on sign-out (control: it is there before)', async () => {
    const { redeemNotice } = await import('../src/applications/redeem');
    redeemNotice.value = 'done';
    expect(redeemNotice.value).toBe('done');
    (await import('../src/forget')).forgetAll();
    expect(redeemNotice.value).toBeNull();
  });

  it('N-AI: a redeem outcome that resolves after sign-out is dropped (control: before sign-out it is shown)', async () => {
    const { forgetAll } = await import('../src/forget');
    const { redeemNotice, startRedeem } = await import('../src/applications/redeem');
    const scrub = await import('../src/boot/scrub');
    const take = vi.spyOn(scrub, 'takeCaptured');
    take.mockReturnValue('T'.repeat(43));
    forgetAll();
    await startRedeem(() => Promise.resolve({}));
    expect(redeemNotice.value).toBe('done'); // control
    forgetAll();
    let finish: () => void = () => undefined;
    const pending = startRedeem(() => new Promise<void>((r) => (finish = r)));
    forgetAll();
    finish();
    await pending;
    expect(redeemNotice.value).toBeNull();
    take.mockRestore();
  });

  it('H-7 sweep: a toast and its Undo never outlive the session (control: shown before sign-out)', async () => {
    const { forgetAll } = await import('../src/forget');
    const { showToast, toast, toastUndo } = await import('../src/toast');
    const undo = vi.fn();
    showToast('Added Warsaw University of Technology', undo);
    expect(toast.value).not.toBeNull(); // control
    forgetAll();
    expect(toast.value).toBeNull();
    expect(toastUndo.value).toBeNull();
    expect(undo).not.toHaveBeenCalled();
  });

  it('N-AC: an unknown handling asks for the Art. 9 consent (controls: NORMAL is open, IN_PERSON has no upload)', async () => {
    const { uploadGateOf } = await import('../src/applications/checklist');
    expect(uploadGateOf({ handling: 'SOMETHING_NEW' } as never)).toBe('ART9_CONSENT');
    expect(uploadGateOf({ handling: 'HEALTH' })).toBe('ART9_CONSENT');
    expect(uploadGateOf({ handling: 'NORMAL' })).toBe('OPEN');
    expect(uploadGateOf({ handling: 'IN_PERSON' })).toBe('IN_PERSON');
  });
});

describe('counselor history (M-B5 H-6)', () => {
  const msg = (id: string, role: string, text: string, extra: Record<string, unknown> = {}) => ({
    id: `00000000-0000-4000-8000-${id.padStart(12, '0')}`,
    role,
    channel: role === 'STAFF' ? 'OPS_CONSOLE' : 'WEB',
    text,
    is_ai_generated: role === 'AI',
    claim_validator_result: 'PASS',
    sources: [],
    created_at: '2026-12-14T10:00:00.000Z',
    ...extra,
  });

  it('loads the conversation on mount (it survives a remount), labels each role and lists sources as text', async () => {
    (await import('../src/forget')).forgetAll();
    respond = (method, path) =>
      method === 'GET' && path.startsWith('/api/v1/counselor/messages')
        ? {
            // newest first, as the route answers
            messages: [
              msg('3', 'STAFF', 'Hi, this is Aysel from the team.'),
              msg('2', 'AI', '<b>Warsaw</b> accepts the attestat.', {
                sources: [{ kind: 'PROGRAM_SPEC', node_id: 'wut:bsc-cs:2027', version: 4 }],
              }),
              msg('1', 'STUDENT', 'Can I apply?'),
            ],
            next_before: null,
          }
        : {};
    const { CounselorPanel } = await import('../src/counselor/CounselorPanel');
    const view = render(wrap(<CounselorPanel />));
    await waitFor(() => expect(view.container.querySelectorAll('[data-message]')).toHaveLength(3));
    const ids = [...view.container.querySelectorAll('[data-message]')].map((e) =>
      e.getAttribute('data-message'),
    );
    expect(ids[0]?.endsWith('1')).toBe(true); // oldest first on screen
    const staff = view.container.querySelector('.chat-bubble-staff');
    expect(staff?.querySelector('[data-role="STAFF"]')).not.toBeNull();
    expect(staff?.querySelector('[data-role="AI"]')).toBeNull(); // control: the team is never tagged as AI
    const ai = view.container.querySelector('[data-message$="2"]');
    expect(ai?.querySelector('[data-role="AI"]')).not.toBeNull();
    expect(ai?.querySelector('b')).toBeNull(); // text only
    expect(ai?.querySelector('[data-testid="chat-sources"]')?.textContent).toContain('wut:bsc-cs:2027 · v4');
    expect(view.container.querySelector('#counselorEmpty')).toBeNull();
    cleanup();
    (await import('../src/forget')).forgetAll();
    const again = render(wrap(<CounselorPanel />));
    await waitFor(() => expect(again.container.querySelectorAll('[data-message]')).toHaveLength(3));
  });

  it('during a takeover the thread is re-read and a staff reply delivered to the web thread appears (control: no takeover, no re-read)', async () => {
    (await import('../src/forget')).forgetAll();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let staffReplied = false;
      let takeover = false;
      respond = (method, path) => {
        if (method === 'GET' && path.startsWith('/api/v1/counselor/messages'))
          return {
            messages: staffReplied ? [msg('9', 'STAFF', 'We checked: your attestat is accepted.')] : [],
            next_before: null,
          };
        if (method === 'POST' && path === '/api/v1/counselor/messages')
          return {
            reply: takeover ? null : 'An AI answer.',
            is_ai_generated: !takeover,
            claim_validator_result: 'PASS',
            ai_disclosure: null,
            human_takeover: takeover,
          };
        return {};
      };
      const gets = () =>
        calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/v1/counselor/messages')).length;
      const { CounselorPanel } = await import('../src/counselor/CounselorPanel');
      const view = render(wrap(<CounselorPanel />));
      await waitFor(() => expect(gets()).toBe(1));
      const input = $(view.container, '#counselorInput') as HTMLInputElement;
      fireEvent.input(input, { target: { value: 'Is it accepted?' } });
      fireEvent.submit($(view.container, '#counselorForm') as HTMLElement);
      await waitFor(() => expect(view.container.querySelector('.chat-bubble-ai')).not.toBeNull());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(gets()).toBe(1); // control: an AI conversation is not polled
      takeover = true;
      fireEvent.input(input, { target: { value: 'Please check by hand.' } });
      fireEvent.submit($(view.container, '#counselorForm') as HTMLElement);
      await waitFor(() =>
        expect(view.container.textContent).toContain(
          copyString('en', 'counselor.human_takeover_active_banner'),
        ),
      );
      staffReplied = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      await waitFor(() =>
        expect(view.container.textContent).toContain('We checked: your attestat is accepted.'),
      );
      expect(view.container.querySelector('.chat-bubble-staff [data-role="STAFF"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('M-B5 H-7 / M-37 / M-38 (counselor across sessions, order, takeover flag)', () => {
  const msg = (id: string, role: string, text: string, at: string, channel = 'WEB') => ({
    id: `00000000-0000-4000-8000-${id.padStart(12, '0')}`,
    role,
    channel,
    text,
    is_ai_generated: role === 'AI',
    claim_validator_result: 'PASS',
    sources: [],
    created_at: at,
  });
  const deferred = <T,>() => {
    let resolve: (v: T) => void = () => undefined;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const PAGE_A = {
    messages: [msg('1', 'STUDENT', 'A: my grades are 4.1', '2026-12-14T10:00:00.000Z')],
    next_before: null,
  };
  const PAGE_B = {
    messages: [msg('2', 'STUDENT', 'B: hello', '2026-12-14T11:00:00.000Z')],
    next_before: null,
  };

  it('H-7 (a): a history page that resolves AFTER sign-out is dropped; the next account loads only its own (control: before sign-out it is kept)', async () => {
    const { forgetAll } = await import('../src/forget');
    const t = await import('../src/counselor/thread');
    forgetAll();
    // control: resolved while the same session is signed in
    respond = () => PAGE_A;
    await t.refreshHistory();
    expect(t.history.value.map((m) => m.text)).toEqual(['A: my grades are 4.1']);
    forgetAll();
    const late = deferred<unknown>();
    respond = () => late.promise;
    const pending = t.refreshHistory();
    const signal = (calls.at(-1)?.options as { signal?: AbortSignal } | undefined)?.signal;
    forgetAll(); // A signs out while the request is in flight
    expect(signal?.aborted).toBe(true); // the request is cancelled where the client can
    respond = () => PAGE_B; // B signs in in the same tab
    late.resolve(PAGE_A);
    await pending;
    expect(t.history.value).toEqual([]);
    expect(t.historyState.value).toBe('idle');
    await t.refreshHistory(); // B's first load
    expect(t.history.value.map((m) => m.text)).toEqual(['B: hello']);
  });

  it('H-7 (b): an ask() answer that resolves after sign-out never reaches the next thread (control: before sign-out it is drawn)', async () => {
    const { forgetAll } = await import('../src/forget');
    const t = await import('../src/counselor/thread');
    forgetAll();
    const reply = {
      reply: 'A, your budget is 3000',
      is_ai_generated: true,
      claim_validator_result: 'PASS',
      ai_disclosure: null,
      human_takeover: false,
    };
    respond = () => reply;
    await t.ask('control question');
    expect(t.thread.value.some((x) => x.role === 'ai' && x.text === reply.reply)).toBe(true);
    forgetAll();
    const late = deferred<unknown>();
    respond = () => late.promise;
    const pending = t.ask('A asks about money');
    forgetAll();
    late.resolve(reply);
    await pending;
    expect(t.thread.value).toEqual([]);
    expect(t.sending.value).toBe(false);
  });

  it('M-37: a polled staff reply is drawn AFTER the live question it answers (server order)', async () => {
    (await import('../src/forget')).forgetAll();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let polled = false;
      respond = (method, path) => {
        if (method === 'GET' && path.startsWith('/api/v1/counselor/messages'))
          return polled
            ? {
                messages: [
                  msg('22', 'STAFF', 'Team: yes, accepted.', '2026-12-14T12:00:05.000Z', 'OPS_CONSOLE'),
                  msg('21', 'STUDENT', 'Is it accepted?', '2026-12-14T12:00:00.000Z'),
                ],
                next_before: null,
              }
            : {
                messages: [msg('9', 'AI', 'Earlier answer.', '2026-12-14T09:00:00.000Z')],
                next_before: null,
              };
        if (method === 'POST')
          return {
            reply: null,
            is_ai_generated: false,
            claim_validator_result: 'PASS',
            ai_disclosure: null,
            human_takeover: true,
          };
        return {};
      };
      const { CounselorPanel } = await import('../src/counselor/CounselorPanel');
      const view = render(wrap(<CounselorPanel />));
      await waitFor(() => expect(view.container.querySelectorAll('[data-message]')).toHaveLength(1));
      fireEvent.input($(view.container, '#counselorInput') as HTMLInputElement, {
        target: { value: 'Is it accepted?' },
      });
      fireEvent.submit($(view.container, '#counselorForm') as HTMLElement);
      await waitFor(() =>
        expect(view.container.textContent).toContain(
          copyString('en', 'counselor.human_takeover_active_banner'),
        ),
      );
      polled = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      await waitFor(() => expect(view.container.textContent).toContain('Team: yes, accepted.'));
      const text = view.container.querySelector('#counselorThread')?.textContent ?? '';
      expect(text.indexOf('Earlier answer.')).toBeLessThan(text.indexOf('Is it accepted?'));
      expect(text.indexOf('Is it accepted?')).toBeLessThan(text.indexOf('Team: yes, accepted.'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('M-39: a takeover that starts after the page was read (takeover.active false) starts the polling when the answer says so (control: an AI answer does not)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      for (const takeover of [false, true]) {
        (await import('../src/forget')).forgetAll();
        calls.length = 0;
        respond = (method, path) => {
          if (method === 'GET' && path.startsWith('/api/v1/counselor/messages'))
            return { messages: [], next_before: null, takeover: { active: false } };
          if (method === 'POST' && path === '/api/v1/counselor/messages')
            return {
              reply: takeover ? null : 'An AI answer.',
              is_ai_generated: !takeover,
              claim_validator_result: 'PASS',
              ai_disclosure: null,
              human_takeover: takeover,
            };
          return {};
        };
        const gets = () =>
          calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/v1/counselor/messages')).length;
        const { CounselorPanel } = await import('../src/counselor/CounselorPanel');
        const view = render(wrap(<CounselorPanel />));
        await waitFor(() => expect(gets()).toBe(1));
        fireEvent.input($(view.container, '#counselorInput') as HTMLInputElement, {
          target: { value: 'A person, please.' },
        });
        fireEvent.submit($(view.container, '#counselorForm') as HTMLElement);
        await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(17_000);
        });
        if (takeover) expect(gets()).toBeGreaterThanOrEqual(3);
        else expect(gets()).toBe(1);
        view.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('M-38: after a reload, the page flag takeover.active keeps the thread polling (control: without the field, an AI-only thread is not polled)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      for (const withFlag of [false, true]) {
        (await import('../src/forget')).forgetAll();
        calls.length = 0;
        respond = (method, path) =>
          method === 'GET' && path.startsWith('/api/v1/counselor/messages')
            ? {
                messages: [msg('31', 'STUDENT', 'Please, a person.', '2026-12-14T12:00:00.000Z')],
                next_before: null,
                ...(withFlag ? { takeover: { active: true } } : {}),
              }
            : {};
        const gets = () =>
          calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/v1/counselor/messages')).length;
        const { CounselorPanel } = await import('../src/counselor/CounselorPanel');
        const view = render(wrap(<CounselorPanel />));
        await waitFor(() => expect(gets()).toBe(1));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(17_000);
        });
        if (withFlag) expect(gets()).toBeGreaterThanOrEqual(3);
        else expect(gets()).toBe(1);
        view.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Telegram link', () => {
  it('the sheet shows a validated t.me link; a link to anywhere else is refused, not shown', async () => {
    let link = `https://t.me/PrometheusEduBot?start=${'T'.repeat(43)}`;
    respond = () => ({ deep_link: link, expires_at: new Date(Date.now() + 600_000).toISOString() });
    const { TelegramLinkModal } = await import('../src/portal/TelegramLink');
    render(wrap(<TelegramLinkModal onClose={vi.fn()} returnFocus={null} />));
    await waitFor(() => expect(document.getElementById('telegramOpenLink')).not.toBeNull());
    expect((document.getElementById('telegramOpenLink') as HTMLAnchorElement).href).toBe(link);
    cleanup();
    link = `https://evil.example/PrometheusEduBot?start=${'T'.repeat(43)}`;
    render(wrap(<TelegramLinkModal onClose={vi.fn()} returnFocus={null} />));
    await waitFor(() => expect(document.getElementById('telegramLinkError')).not.toBeNull());
    expect(document.getElementById('telegramOpenLink')).toBeNull();
  });
});
