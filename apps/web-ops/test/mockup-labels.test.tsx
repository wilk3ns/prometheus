// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { QueryClientProvider } from '@tanstack/preact-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCockpitState } from '../src/modules/state';
import { createQueryClient, routeTree } from '../src/router';
import { sessionState } from '../src/session';

/**
 * R5a H-3R: the DESIGNED labels of the shell, Module 7 and Module 8, zone by zone, as `mockup/intelligence.{html,js}` (vault pin 48798e0)
 * draws them. The build must render every one of them (a relabel fails here), and with PROMETHEUS_VAULT_DIR every one of them must be in the
 * pinned mockup (the list itself cannot drift from the design). A value the server does not serve is "not measured" next to its label, never
 * a substitute under it.
 */
const LABELS = {
  shell: [
    'OPERATIONS',
    'INTELLIGENCE',
    'Command Center',
    'AI Telemetry & Burn',
    'Student 360°',
    'Wiki Studio',
    'Portal Adapters',
    'Billing & Audit',
    'Experience Looking Glass',
    'Attention Observatory',
    'RBAC',
    'RAW EXPORT',
    'HTTP 403 BANNED',
    'CADENCE',
    'MON 10:00 BAKU',
  ],
  m8Ribbon: [
    'WINDOW',
    '7d',
    '14d',
    '30d',
    'LOCALE',
    'SURFACE',
    'All Surfaces',
    'COMPARE',
    'Off',
    'ZERO STORAGE',
  ],
  m8Head: [
    'MODULE 08 · BEHAVIORAL INTELLIGENCE · ADR-12',
    'ENGAGED SESSIONS',
    'UPDATED',
    'Open Looking Glass (M7)',
  ],
  m8Zone1: [
    'ENGAGED LANDING → CALL',
    'CALL COMPLETION',
    'MATCH → CART',
    'PARENT OPEN → PAY',
    'MEDIAN TIME-TO-SUBMIT',
  ],
  m8Zone2: [
    'ZONE 02 · STAGE 0–8 CONVERSION PHYSICS',
    '9-Step Full-Funnel Drop-Off Waterfall & DVLS Leak Bar',
    'Current',
    'Prior Period',
    'Target',
    'RECOVERABLE DVLS:',
    'Click any funnel step row to open the 620px Micro-Friction Decomposition Drawer and jump directly into Module 7 Looking Glass.',
    'Landed >10s (AET ≥15s)',
    'OTP Verified & 3-Tap Routed',
    'Voice / Chat Connected',
    'Intake Completed (≥90% slots)',
    'Match Shortlist → Cart',
    'Parent Pay Link Opened',
    'Order Paid (Net ex-VAT)',
    'Vault Docs Validated (Stage 5)',
    'Official Portal Submitted',
    'Baseline Cohort',
  ],
  m8Zone3: [
    'ZONE 03A · STUDENT LENS',
    'Student Attention & Momentum',
    'S1 · S5 · S6',
    'Voice / Chat Survival Histogram (15s Buckets)',
    'EB-ACB:',
    'Stage 5 Vault Document-Stall Walls (Median Pending Hours)',
    'Click bar → M7',
    'Bridge 3 · Mode A Chrome Co-Pilot Install Rail',
    'DSCI-3:',
    'ZONE 03B · PARENT LENS · pay.prometheus.app',
    'Parent Trust & Hesitation',
    'PHM',
    '6-Block Checkout Reach / Dwell / Expand / Exit Strip',
    'PTN ZERO-PII COUNTERS',
    'Identity & Child Name',
    'Uni List & Rəsmi Mənbə',
    'EUR / ≈AZN VAT Ledger',
    '4-Pt Reassurance Accordion',
    'VÕS § 53 & <18 Waivers',
    'Apple/Google Pay & Card',
    'CB-02 · AZ Issuer Bank Soft-Decline Recovery',
    'Pre-CB-02',
    'AZ Issuer BIN',
    '1st-Try OK',
    '30m Retry Rec.',
    'WA Concierge',
    'Birbank (Kapital)',
    'ABB (IBAR)',
    'Pasha Bank',
    'LeoBank',
  ],
  m8Zone4: [
    'ZONE 04 · ATTRIBUTION & RETENTION · k≥5 ENFORCED',
    'Acquisition Hook-to-Revenue Matrix & Weekly Cohorts',
    'Hook-to-Revenue Matrix',
    'Weekly Retention Cohorts',
    'Creative Hook / Source (utm_content)',
    'Engaged %',
    'Call Done',
    'Paid %',
    'RPEV',
    'CAC-Hook',
    'Net EUR',
    'Verdict',
    'SQL GUARD: HAVING COUNT(DISTINCT actor_key) >= 5',
    'Monochromatic active-applicant retention from OTP verification. Cells with fewer than 5 unique actors are masked at query level (GDPR Recital 26).',
    'Cohort Week',
    'n (Actors)',
    'D14',
    'D30',
  ],
  m8Zone5: [
    'ZONE 05 · SAFE A/B LEDGER · DB LOCKED 9 LEGAL SURFACES',
    'Active Experiments & Tuning Ledger',
    '9 LEGAL SURFACES DB-LOCKED',
    'Control',
    'Variant B',
    'HMAC-SHA256 Bucket',
  ],
  m8Drawer: [
    'MICRO-FRICTION DECOMPOSITION · MODULE 08',
    'RETENTION / COUNT',
    'VELOCITY (p50 / p90)',
    'HTI ≥ 35 / DVLS',
    'Drop-Off Decomposition (WebView / Locale / Bank BIN)',
    'Active Engaged Dwell Comparison (AET)',
    'MEDIAN DWELL BEFORE EXIT',
    'MEDIAN DWELL BEFORE ADVANCE',
    'Correlated Doc 11 Layer 0 Implicit Signals (Zero PII)',
    'RAW EXPORT 403',
    'Inspect Cohort in Looking Glass',
  ],
  m8Modal: [
    'POSTGRES CHECK PASSED: chk_experiment_safe_slot_prefix',
    '9 HARD-LOCKED LEGAL SURFACES UNTOUCHED',
    'VÕS § 53(4) Waiver & § 55 Email',
    '<18 Guardian Consent Gate',
    'No-Guarantee / Zero-Escrow Box',
    'EU AI Act Art. 50 Disclosures',
    'Scenario A/B/D Refund Clarity',
    'Option C Pricing & VAT Split',
    'Tier 2 Ad Consent Banner',
    'Mode B 1-Click Sign-Off',
    'AZ Ad Law No. 1281-IVQ Guard',
    'MANDATORY AUDIT JUSTIFICATION (MIN 12 CHARS)',
    'SLOT:',
    'LIFT:',
    'CONF:',
  ],
  m7Head: [
    'MODULE 07 · AI EXPERIENCE FORENSICS · ADR-11',
    'SCRUBBED-ONLY · ZERO AUDIO DEFAULT',
    'Back to Observatory (M8)',
  ],
  m7Zone1: [
    'AI TRUST INDEX',
    'OPEN P1 FRICTION PINS',
    'VLM INLINE EDIT RATE',
    'FRICTION-CORRELATED LATENCY',
    'LEADING CIRCUIT BREAKERS',
    'Pre-CB-01',
    'Pre-CB-04',
    'Pre-CB-06',
  ],
  m7Zone2: [
    'ZONE 02 · 6 AI STAGES × 5 SIGNAL AXES',
    'Per-Stage Friction Heatmap',
    '<2%',
    '2–5.9%',
    '≥6%',
    'AI Stage',
    'Accuracy',
    'AZ/RU Lang',
    'Latency',
    'UX Clarity',
    'Trust/Legal',
    'S1 Voice / Chat Intake',
    'S2 Match & Triage',
    'S4 Deep Wiki & Citations',
    'S5 VLM Document Vault',
    'S6 Chrome Co-Pilot',
    'S7 AI Counselor & Inbox',
  ],
  m7Zone3: [
    'ZONE 03 · SQL-VERIFIED CLUSTERS & LIVE STREAM',
    'Triage Queue',
    'Lab Live',
    'Showing 1 of 1 items',
    'paid affected',
    'View Funnel Drop Impact ↗',
    'Inspect Replay →',
  ],
  m7Drawer: [
    'PAID AFFECTED',
    'Pre-Friction Behavior Trail (Module 8 ·',
    'structural events)',
    'Toggle ▾',
    'Export Eval Case',
    'Escalate / Mark Fixed →',
  ],
} as const;

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
const pageText = (): string => norm(document.body.textContent ?? '');

function expectLabels(zone: keyof typeof LABELS): void {
  const text = pageText();
  const missing = LABELS[zone].filter((l) => !text.includes(norm(l)));
  expect(missing, `${zone}: drawn labels missing from the build`).toEqual([]);
}

const EVENT = {
  id: 'e0000000-0000-4000-8000-000000000001',
  applicant_id: 'a0000000-0000-4000-8000-000000000009',
  order_id: null,
  respondent_role: 'STUDENT',
  subject_type: 'DOC_VERDICT',
  target_id: 't1',
  surface_code: 'web',
  sentiment: 'DOWN',
  reason_codes: ['WRONG_VERDICT'],
  comment: null,
  route: null,
  prompt_version: null,
  loop_resolved_at: null,
  created_at: '2026-12-10T10:00:00Z',
};

function stubApi() {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      await Promise.resolve();
      const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost');
      urls.push(url.pathname);
      const p = url.pathname;
      if (p === '/api/v1/admin/me')
        return Response.json({
          admin_id: 'a',
          role: 'SUPER_ADMIN',
          amr: ['webauthn'],
          capabilities: [
            'OBS_CORE_READ',
            'OBS_FINANCE_READ',
            'LG_AGGREGATE_READ',
            'LG_FULL_READ',
            'LG_LOOP_WORK',
            'EXPERIMENT_WORK',
            'TELEMETRY_READ',
            'INBOX_READ',
            'APPLICANT_360_READ',
            'WIKI_STUDIO_READ',
            'PORTALS_HEALTH_READ',
            'REFUND_LEDGER_READ',
          ],
        });
      if (p.endsWith('/observatory/waterfall'))
        return Response.json({
          view: 'waterfall',
          disclosure: 'FULL',
          k_min: 1,
          window_days: 28,
          unmapped_steps: [],
          cells: [
            {
              day: '2026-12-10',
              step: 1,
              step_key: 'landing_engaged_10s',
              suppressed: false,
              distinct_actors: 10,
              retention_from_prev_pct: null,
            },
          ],
        });
      if (p.endsWith('/observatory/killers'))
        return Response.json({
          view: 'killers',
          disclosure: 'FULL',
          k_min: 1,
          window_days: 14,
          partial: false,
          killers: [],
        });
      if (p.endsWith('/observatory/experiments'))
        return Response.json({
          experiments: [
            {
              experiment_key: 'exp_a',
              slot_key: 'landing.hero_v2',
              variants: ['a', 'b'],
              status: 'RUNNING',
              traffic_pct: 10,
              created_at: '2026-12-01T00:00:00Z',
              started_at: '2026-12-02T00:00:00Z',
              stopped_at: null,
            },
          ],
        });
      if (p.endsWith('/looking-glass/stream')) return Response.json({ events: [EVENT], next_before: null });
      if (p.endsWith('/replay')) return Response.json({ event: EVENT, signals: [] });
      return new Response('{"code":"FORBIDDEN","status":403}', { status: 403 });
    }),
  );
  return urls;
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

beforeEach(() => {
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
  resetCockpitState();
  sessionState.value = 'unknown';
});

describe('the build renders every drawn label (R5a H-3R)', () => {
  it('shell + Module 8: ribbon, head, zones 1-5, step drawer and the experiment modal', async () => {
    stubApi();
    mount('/m8');
    await screen.findByText('Landed >10s (AET ≥15s)');
    await screen.findByText('HMAC-SHA256 Bucket');
    for (const zone of [
      'shell',
      'm8Ribbon',
      'm8Head',
      'm8Zone1',
      'm8Zone2',
      'm8Zone3',
      'm8Zone4',
      'm8Zone5',
    ] as const)
      expectLabels(zone);
    // the substitutes are gone: no "Σ DAILY" relabel in the head, no live traffic figure in the experiment pill
    expect(pageText()).not.toContain('ENGAGED (Σ DAILY)');
    expect(pageText()).not.toContain('% TRAFFIC');
    fireEvent.click(screen.getByText('Landed >10s (AET ≥15s)'));
    await screen.findByText('VELOCITY (p50 / p90)');
    expectLabels('m8Drawer');
    fireEvent.click(screen.getByRole('button', { name: 'Change / Stop…' }));
    await screen.findByText('9 HARD-LOCKED LEGAL SURFACES UNTOUCHED');
    expectLabels('m8Modal');
  });

  it('steps the server does not measure as drawn say so (control: a measured step shows its count)', async () => {
    stubApi();
    mount('/m8');
    const unmeasured = await screen.findByText('Parent Pay Link Opened');
    expect(unmeasured.closest('.wf-row')?.textContent).toContain('NOT MEASURED');
    const measured = screen.getByText('Landed >10s (AET ≥15s)');
    expect(measured.closest('.wf-row')?.textContent).toContain('n=10');
  });

  it('Module 7: head, health strip with the three Pre-CB indicators, the drawn heatmap, the queue and the replay drawer', async () => {
    const urls = stubApi();
    mount('/m7');
    await screen.findByText('Showing 1 of 1 items');
    for (const zone of ['shell', 'm7Head', 'm7Zone1', 'm7Zone2', 'm7Zone3'] as const) expectLabels(zone);
    const cell = screen.getByTestId('pre-breakers');
    expect([...cell.querySelectorAll('.semantic-pill')].map((p) => norm(p.textContent ?? ''))).toEqual([
      'Pre-CB-01 not measured',
      'Pre-CB-04 not measured',
      'Pre-CB-06 not measured',
    ]);
    // control: no live breaker state is drawn in the leading cell, and the page never asks for one
    expect(cell.textContent).not.toMatch(/\bCB-0[1-6]\s*[✓⚑✕]/);
    expect(urls.some((u) => u.endsWith('/breakers'))).toBe(false);
    expect(screen.getByTestId('m7-head-pill').textContent).not.toMatch(/K5|FULL|k≥/);
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Replay →' }));
    await waitFor(() => expectLabels('m7Drawer'));
  });
});

describe('R5a cycle-3 batch: units and inert slots said in place', () => {
  it('M-12 actor-days, M-13 target marker, N-11 inert hint, N-12 title slot, N-13 drawn textarea, the neutral P1 badge', async () => {
    stubApi();
    mount('/m8');
    const row = (await screen.findByText('Landed >10s (AET ≥15s)')).closest('.wf-row') as HTMLElement;
    expect(row.textContent).toContain('n=10 actor-days');
    expect(row.querySelector('.wf-target-marker')).not.toBeNull();
    expect(row.textContent).toContain('target: not measured');
    expect(screen.getByText('Click bar → M7').getAttribute('aria-disabled')).toBe('true');
    expect((await screen.findByTestId('exp-title')).textContent).toBe('TITLE NOT MEASURED');
    const rail = screen.getByRole('complementary', { name: 'Backoffice Modules' });
    const p1 = [...rail.querySelectorAll('.rail-badge')].find((b) => b.textContent === '— P1');
    expect(p1?.classList.contains('rail-badge--ink')).toBe(true);
    expect(p1?.classList.contains('rail-badge--crimson')).toBe(false);
    fireEvent.click(row);
    expect((await screen.findByText('VELOCITY (p50 / p90)')).closest('dialog')?.textContent).toContain(
      'actor-days',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Change / Stop…' }));
    const area = await screen.findByLabelText('MANDATORY AUDIT JUSTIFICATION (MIN 12 CHARS)');
    expect(area.classList.contains('whisper-textarea')).toBe(true);
    expect(area.getAttribute('placeholder')).toMatch(/^e\.g\., 98\.4% confidence/);
  });
});

/** HTML text of the mockup with its entities decoded (the subset it uses). */
function decode(html: string): string {
  const named: Record<string, string> = {
    amp: '&',
    middot: '·',
    ndash: '–',
    mdash: '—',
    rarr: '→',
    larr: '←',
    ge: '≥',
    le: '≤',
    lt: '<',
    gt: '>',
    deg: '°',
    times: '×',
    Otilde: 'Õ',
    sect: '§',
    ldquo: '“',
    rdquo: '”',
    minus: '−',
    nbsp: ' ',
  };
  return html
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&([A-Za-z]+);/g, (m, n: string) => named[n] ?? m);
}

const VAULT = process.env['PROMETHEUS_VAULT_DIR'];

describe.skipIf(VAULT === undefined)(
  'every pinned label is drawn in the mockup at 48798e0 (the list cannot drift)',
  () => {
    it('each label is in intelligence.html or intelligence.js', () => {
      const show = (file: string): string =>
        execFileSync('git', ['show', `48798e0:mockup/${file}`], {
          cwd: VAULT,
          encoding: 'utf8',
          maxBuffer: 16 << 20,
        });
      const source = norm(decode(show('intelligence.html')) + ' ' + decode(show('intelligence.js')));
      // values the build fills in a drawn template, and the strings the mockup composes from parts
      const composed = new Set([
        'Showing 1 of 1 items',
        'Pre-Friction Behavior Trail (Module 8 ·',
        'PAID AFFECTED',
      ]);
      const absent = Object.values(LABELS)
        .flat()
        .filter((l) => !composed.has(l) && !source.includes(norm(l)));
      expect(absent).toEqual([]);
      expect(source).toContain("'Showing ' + filtered.length + ' of ' + triageItems.length + ' items'");
      expect(source).toContain("Pre-Friction Behavior Trail (Module 8 · ' + trail.length");
      expect(source).toContain("' PAID AFFECTED'");
    });
  },
);
