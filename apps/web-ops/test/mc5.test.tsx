// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { apiPath } from '@prometheus/api-client';
import {
  CRAWL_MODES as C_MODES,
  CrawlTargetKey,
  DestinationCountry,
  FetchMode,
  LayerHint,
  OrgKind,
  STEP_UP_ACTIONS,
  WIKI_LAYERS as C_LAYERS,
} from '@prometheus/contracts';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import type { VNode } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CRAWL_MODES,
  DESTINATION_COUNTRIES,
  FETCH_MODES,
  LAYER_HINTS,
  ORG_KINDS,
  TARGET_KEY,
  WIKI_LAYERS,
  filedRequests,
  parseFieldValue,
  resetM4,
  valueAt,
} from '../src/modules/m4/data';
import { resetCockpitState } from '../src/modules/state';
import { createQueryClient, routeTree } from '../src/router';
import { sessionState } from '../src/session';

/** T7 M-C5: Module 4 Knowledge Wiki Studio at the network boundary; the UI proposes, the curator decides. Each rule with its control. */

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args) as unknown,
  startRegistration: vi.fn(),
}));

const ASSERTION = { id: 'c', rawId: 'c', type: 'public-key', response: {}, clientExtensionResults: {} };
const NODE = {
  layer: 'PROGRAM_SPEC',
  node_key: 'polimi:msc-cse:2027-FALL',
  version: 4,
  actor: 'CURATOR',
  quarantine_reason_code: null,
  fields: { deadlines: { round_2: '2027-04-30' }, tuition_eur: 3900 },
  quarantine_evidence: null,
  locked_field_paths: ['tuition_eur'],
  history: [
    {
      version: 4,
      actor: 'CURATOR',
      reason: 'DEEP_VERIFIED',
      quarantine_reason_code: null,
      created_at: '2026-12-01T00:00:00Z',
    },
  ],
  updated_at: '2026-12-01T00:00:00Z',
};
const ROW = {
  layer: NODE.layer,
  node_key: NODE.node_key,
  version: 4,
  actor: 'CURATOR',
  verification_depth: 'DEEP_VERIFIED',
  updated_at: '2026-12-01T00:00:00Z',
};
const TARGET = {
  target_key: 'polimi:msc-cse:2027-fall',
  country_iso2: 'IT',
  layer_hint: 'PROGRAM',
  seed_urls: ['https://www.polimi.it/en/admissions'],
  max_depth: 1,
  max_pages: 10,
  active: true,
  bound_layer: null,
  bound_node_key: null,
  season: null,
  last_crawled_at: null,
  updated_at: '2026-12-01T00:00:00Z',
  latest_snapshot: null,
  latest_run: null,
};

type Call = { path: string; method: string; body: unknown };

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
      });
      if (url.pathname === '/api/v1/admin/me')
        return Response.json({ admin_id: 'a', role: 'WIKI_EDITOR', amr: ['webauthn'], capabilities: caps });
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
  return router;
}

const optionsOf = (calls: Call[]) =>
  calls
    .filter((c) => c.path === '/api/v1/admin/step-up/options')
    .map((c) => c.body as { action_type: string; payload: Record<string, unknown> });

const WIKI_EDITOR = [
  'WIKI_STUDIO_READ',
  'WIKI_CRAWLER_READ',
  'WIKI_HUMAN_EDIT',
  'WIKI_UNQUARANTINE',
  'WIKI_MANUAL_QUARANTINE',
  'WIKI_SCHEMA_DECISION',
  'WIKI_DISPLAY_NAMES_EDIT',
  'WIKI_CRAWL_TARGET_UPSERT',
];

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
  resetM4();
  sessionState.value = 'unknown';
  startAuthentication.mockReset();
});

describe('M4 model', () => {
  it('the bundle copies of the Wiki closed lists and shapes are the contracts', () => {
    expect([...WIKI_LAYERS]).toEqual([...C_LAYERS]);
    expect([...DESTINATION_COUNTRIES]).toEqual(DestinationCountry.options);
    expect([...ORG_KINDS]).toEqual(OrgKind.options);
    expect([...FETCH_MODES]).toEqual(FetchMode.options);
    expect([...LAYER_HINTS]).toEqual(LayerHint.options);
    expect([...CRAWL_MODES]).toEqual([...C_MODES]);
    for (const k of ['polimi:msc-cse:2027-fall', 'a:b', 'Polimi:x', 'polimi'])
      expect(TARGET_KEY.test(k)).toBe(CrawlTargetKey.safeParse(k).success);
  });

  it('a field value is JSON (a bare word is refused); the current value is read at its dotted path', () => {
    expect(parseFieldValue('"2027-05-15"')).toEqual({ ok: true, value: '2027-05-15' });
    expect(parseFieldValue('2027-05-15').ok).toBe(false);
    expect(parseFieldValue('').ok).toBe(false);
    expect(valueAt(NODE.fields, 'deadlines.round_2')).toBe('2027-04-30');
    expect(valueAt(NODE.fields, 'deadlines.round_9')).toBeUndefined();
  });
});

describe('M4 human edit: a signed REQUEST to the curator, never a write', () => {
  it('signs the full contract payload (season omitted when empty, lock true, the read version) to the node route; filed as QUEUED', async () => {
    const calls = stubApi(WIKI_EDITOR, (path, method) => {
      if (path.startsWith('/api/v1/admin/wiki/nodes?'))
        return Response.json({ nodes: [ROW], next_cursor: null });
      if (method === 'GET' && path === apiPath`/api/v1/admin/wiki/nodes/${NODE.layer}/${NODE.node_key}`)
        return Response.json(NODE);
      if (method === 'POST' && path.endsWith('/edits')) {
        const body = calls.at(-1)?.body as { payload: { request_id: string } };
        return Response.json({ request_id: body.payload.request_id, status: 'QUEUED' }, { status: 202 });
      }
      if (method === 'GET' && path.startsWith('/api/v1/admin/wiki/requests/'))
        return Response.json({ request_id: path.split('/').at(-1), status: 'APPLIED', detail_code: null });
      return undefined;
    });
    const router = mount('/m4');
    fireEvent.click(await screen.findByRole('button', { name: /^Open / }));
    expect(await screen.findByTestId('locked-paths')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit a field…' }));
    fireEvent.input(await screen.findByLabelText(/FIELD PATH/), { target: { value: 'deadlines.round_2' } });
    expect(screen.getByTestId('edit-current').textContent).toContain('"2027-04-30"');
    fireEvent.input(screen.getByLabelText('NEW VALUE (JSON)'), { target: { value: '2027-05-15' } });
    fireEvent.input(screen.getByLabelText(/OFFICIAL SOURCE URL/), {
      target: { value: 'https://www.polimi.it/en/admissions' },
    });
    fireEvent.input(screen.getByLabelText(/VERBATIM QUOTE/), {
      target: { value: 'Round 2 closes on 15 May 2027.' },
    });
    fireEvent.input(screen.getByLabelText(/MANDATORY REASON/), {
      target: { value: 'official page changed' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    expect(await screen.findByText(/not valid JSON/)).toBeTruthy(); // control: a bare date is not JSON, nothing is signed
    expect(optionsOf(calls)).toHaveLength(0);
    fireEvent.input(screen.getByLabelText('NEW VALUE (JSON)'), { target: { value: '"2027-05-15"' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & request edit/ }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/edits'))).toBe(true));
    const [signed] = optionsOf(calls);
    expect(signed?.action_type).toBe('WIKI_HUMAN_EDIT');
    expect(signed?.payload).toEqual({
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      layer: 'PROGRAM_SPEC',
      node_key: NODE.node_key,
      reason: 'official page changed',
      kind: 'HUMAN_EDIT',
      expected_version: 4,
      field_path: 'deadlines.round_2',
      value: '2027-05-15',
      source_url: 'https://www.polimi.it/en/admissions',
      verbatim_quote: 'Round 2 closes on 15 May 2027.',
      lock: true,
    });
    expect(Object.hasOwn(signed?.payload ?? {}, 'season')).toBe(false);
    expect(STEP_UP_ACTIONS.WIKI_HUMAN_EDIT.payload.safeParse(signed?.payload).success).toBe(true);
    const sent = calls.find((c) => c.path.endsWith('/edits'));
    expect(sent?.path).toBe(apiPath`/api/v1/admin/wiki/nodes/${NODE.layer}/${NODE.node_key}/edits`);
    expect((sent?.body as { payload: unknown }).payload).toEqual(signed?.payload);
    expect(filedRequests.value[0]).toMatchObject({ kind: 'HUMAN_EDIT', status: 'QUEUED' });
    // the curator's outcome is read back by id
    await router.navigate({ to: '/m4/$area', params: { area: 'requests' } });
    fireEvent.click(await screen.findByRole('button', { name: /^Check status/ }));
    await waitFor(() =>
      expect(within(screen.getByTestId('requests-table')).getByText('APPLIED')).toBeTruthy(),
    );
  });
});

describe('M4 roles and the crawler', () => {
  it('a Wiki Editor reads the allowlist but cannot change it or trigger a crawl (control: SUPER_ADMIN can, and signs the omitted-optional payload)', async () => {
    stubApi(WIKI_EDITOR, (path) => {
      if (path === '/api/v1/admin/wiki/allowlist') return Response.json({ hosts: [] });
      if (path === '/api/v1/admin/wiki/crawl-targets') return Response.json({ targets: [TARGET] });
      if (path === '/api/v1/admin/wiki/crawl-runs') return Response.json({ runs: [] });
      return undefined;
    });
    mount('/m4/crawler');
    expect(await screen.findByTestId('targets-table')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add host…' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Crawl now…/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Seasonal build…' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Change…/ })).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    const calls = stubApi(
      [...WIKI_EDITOR, 'WIKI_ALLOWLIST_UPSERT', 'WIKI_CRAWL_TRIGGER', 'WIKI_SEASONAL_BUILD'],
      (path, method) => {
        if (path === '/api/v1/admin/wiki/allowlist') return Response.json({ hosts: [] });
        if (path === '/api/v1/admin/wiki/crawl-targets') return Response.json({ targets: [TARGET] });
        if (path === '/api/v1/admin/wiki/crawl-runs' && method === 'GET') return Response.json({ runs: [] });
        if (method === 'POST') return Response.json({ request_id: 'r', status: 'QUEUED' }, { status: 202 });
        return undefined;
      },
    );
    mount('/m4/crawler');
    fireEvent.click(await screen.findByRole('button', { name: /^Crawl now…/ }));
    fireEvent.input(await screen.findByLabelText(/MANDATORY REASON/), {
      target: { value: 'deadline page moved' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & request crawl/ }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/admin/wiki/crawl-runs')).toBe(true),
    );
    const payload = optionsOf(calls)[0]?.payload;
    expect(payload).toMatchObject({
      kind: 'CRAWL_RUN_TRIGGER',
      target_key: TARGET.target_key,
      mode: 'CRAWL_ONLY',
    });
    expect(Object.hasOwn(payload ?? {}, 'season')).toBe(false);
    expect(STEP_UP_ACTIONS.WIKI_CRAWL_TRIGGER.payload.safeParse(payload).success).toBe(true);
    expect(screen.getByRole('button', { name: 'Add host…' })).toBeTruthy();
  });

  it('a role without the Wiki reads gets the 403 page (control: the M4 rail item is not offered)', async () => {
    stubApi(['TELEMETRY_READ'], () => undefined);
    mount('/m4/nodes');
    expect(await screen.findByTestId('forbidden')).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'Backoffice Modules' }).textContent).not.toContain(
      'Wiki Studio',
    );
  });
});

describe('R7 cycle 1 fixes (M4)', () => {
  it('H-4 the signed value renders as typed JSON: "30" ≠ 30, "true" ≠ true, "null" ≠ null, "" is shown', async () => {
    const { JsonValue } = await import('../src/ui/actions');
    const shown = (v: unknown) => {
      const { container, unmount } = render(<JsonValue value={v} />);
      const text = container.textContent ?? '';
      unmount();
      return text;
    };
    expect(shown('30')).toBe('string"30"');
    expect(shown(30)).toBe('number30');
    expect(shown('true')).toBe('string"true"');
    expect(shown(true)).toBe('booleantrue');
    expect(shown('null')).toBe('string"null"');
    expect(shown(null)).toBe('nullnull');
    expect(shown('')).toBe('string""');
    expect(shown('a​b')).toBe('string"a\\u200Bb"');
  });

  it('M-16 every invisible / bidi / format character is shown as its code point, by Unicode property (controls: plain text, newline, tab, an emoji)', async () => {
    const { visibleText } = await import('../src/ui/actions');
    const cases: readonly (readonly [string, string])[] = [
      ['\u061C', '\\u061C'], // ARABIC LETTER MARK (bidi)
      ['\u00AD', '\\u00AD'], // soft hyphen
      ['\u180E', '\\u180E'], // Mongolian vowel separator
      ['\u{E0041}', '\\u{E0041}'], // TAG LATIN CAPITAL LETTER A (ASCII smuggling)
      ['\u{E007F}', '\\u{E007F}'], // CANCEL TAG
      ['\uFE0F', '\\uFE0F'], // variation selector 16
      ['\u{E0100}', '\\u{E0100}'], // variation selector 17
      ['\u034F', '\\u034F'], // combining grapheme joiner
      ['\u115F', '\\u115F'], // Hangul choseong filler
      ['\u3164', '\\u3164'], // Hangul filler
      ['\u2028', '\\u2028'], // line separator
      ['\u00A0', '\\u00A0'], // no-break space
      ['\u202F', '\\u202F'], // narrow no-break space
      ['\u202E', '\\u202E'], // right-to-left override
      ['\uD800', '\\uD800'], // lone surrogate
      ['\u0007', '\\u0007'], // a control character
      ['\u{F0000}', '\\u{F0000}'], // private use
    ];
    for (const [raw, shown] of cases) expect(visibleText(`a${raw}b`), shown).toBe(`a${shown}b`);
    for (const plain of ['Fee: 3,900 EUR.', 'line one\nline two', 'a\tb', 'Bakı — Bakу', 'ok 👍'])
      expect(visibleText(plain)).toBe(plain);
  });

  it('M-16 a text not in NFC and an integer beyond 2^53 − 1 are flagged beside the signed value (controls: NFC text, a safe integer)', async () => {
    const { JsonValue, SignedText } = await import('../src/ui/actions');
    const warnings = (node: VNode) => {
      const { container, unmount } = render(node);
      const out = [...container.querySelectorAll('[data-testid="signed-warning"]')].map(
        (e) => e.textContent ?? '',
      );
      unmount();
      return out;
    };
    expect(warnings(<SignedText value={'Cafe\u0301'} />).join()).toContain('NOT NFC');
    expect(warnings(<SignedText value={'Caf\u00E9'} />)).toEqual([]);
    expect(warnings(<JsonValue value={{ fee: 2 ** 53 + 2 }} />).join()).toContain('INTEGER BEYOND');
    expect(warnings(<JsonValue value={{ fee: 3900 }} />)).toEqual([]);
    expect(warnings(<JsonValue value={['ok', 'e\u0301']} />).join()).toContain('NOT NFC');
  });

  const editTo = async (value: string) => {
    fireEvent.click(await screen.findByRole('button', { name: /^Open / }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit a field…' }));
    fireEvent.input(await screen.findByLabelText(/FIELD PATH/), { target: { value: 'tuition_eur' } });
    fireEvent.input(screen.getByLabelText('NEW VALUE (JSON)'), { target: { value } });
    fireEvent.input(screen.getByLabelText(/OFFICIAL SOURCE URL/), {
      target: { value: 'https://www.polimi.it/fees' },
    });
    fireEvent.input(screen.getByLabelText(/VERBATIM QUOTE/), { target: { value: 'Fee: 3,900 EUR.' } });
    fireEvent.input(screen.getByLabelText(/MANDATORY REASON/), { target: { value: 'official fee' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
  };

  it('M-3 the edit review shows before → after with types; M-4 a lost answer is listed with its id as OUTCOME UNKNOWN; H-3 the same draft re-signs the same request_id', async () => {
    let lose = true;
    const calls = stubApi(WIKI_EDITOR, (path, method) => {
      if (path.startsWith('/api/v1/admin/wiki/nodes?'))
        return Response.json({ nodes: [ROW], next_cursor: null });
      if (method === 'GET' && path.includes('/wiki/nodes/')) return Response.json(NODE);
      if (method === 'POST' && path.endsWith('/edits'))
        return lose
          ? new Response('{"code":"INTERNAL","status":502}', { status: 502 })
          : Response.json({ request_id: 'x', status: 'QUEUED' }, { status: 202 });
      return undefined;
    });
    mount('/m4/nodes');
    await editTo('"3900"');
    const diff = await screen.findByTestId('edit-diff');
    expect(diff.textContent).toContain('before: number 3900');
    expect(diff.textContent).toContain('after: string "3900"');
    fireEvent.click(screen.getByRole('button', { name: /Sign with passkey & request edit/ }));
    expect(await screen.findByTestId('unknown-outcome')).toBeTruthy();
    const first = optionsOf(calls)[0]?.payload['request_id'];
    expect(filedRequests.value[0]).toMatchObject({ request_id: first, status: 'OUTCOME UNKNOWN' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    lose = false;
    // the same drafted request reopened: the same request_id is signed again
    fireEvent.click(await screen.findByRole('button', { name: 'Edit a field…' }));
    fireEvent.input(await screen.findByLabelText(/FIELD PATH/), { target: { value: 'tuition_eur' } });
    fireEvent.input(screen.getByLabelText('NEW VALUE (JSON)'), { target: { value: '"3900"' } });
    fireEvent.input(screen.getByLabelText(/OFFICIAL SOURCE URL/), {
      target: { value: 'https://www.polimi.it/fees' },
    });
    fireEvent.input(screen.getByLabelText(/VERBATIM QUOTE/), { target: { value: 'Fee: 3,900 EUR.' } });
    fireEvent.input(screen.getByLabelText(/MANDATORY REASON/), { target: { value: 'official fee' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review payload →' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sign with passkey & request edit/ }));
    await waitFor(() => expect(optionsOf(calls)).toHaveLength(2));
    expect(optionsOf(calls)[1]?.payload['request_id']).toBe(first);
  });
});
