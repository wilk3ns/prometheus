import { useMutation, useQuery, useQueryClient } from '@tanstack/preact-query';
import { useNavigate } from '@tanstack/react-router';
import { apiPath } from '@prometheus/api-client';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import {
  experimentsQuery,
  killersQuery,
  waterfallQuery,
  type Experiment,
  type WaterfallAnswer,
} from '../../data';
import { LockIcon, Sparkline } from '../../mockup/icons';
import { showToast } from '../../toast';
import { utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { AuditModal, Bar, Drawer } from '../../ui/overlays';
import { OpsProblem } from '../../ui/problem';
import { Loading, NotMeasured, Note, ProblemNote } from '../../ui/states';
import { OBS_WINDOWS, SUBJECT_OF_STEP, m7Cohort, m8Compare, m8Highlight, m8Window } from '../state';
import {
  PULSE_CELLS,
  WATERFALL_STEPS,
  windowAnchor,
  deltaPp,
  formatDelta,
  leakOf,
  nf,
  splitWindow,
  stepLabel,
  stepNum,
  stepRatio,
  summarize,
  type StepSummary,
} from './model';

const kLabel = (answer: { readonly k_min: number; readonly disclosure: string } | undefined): string =>
  answer === undefined ? 'k≥5 ANON' : answer.k_min === 1 ? 'k≥1 FULL · AUDITED' : 'k≥5 ANON';

/**
 * Module 8 — Attention Observatory (docs/08 Module 8, docs/12), PORT of mockup `#viewModule8` on the ops-api's reads: the waterfall (Zones 1
 * and 2), the conversion killers and paid orders by buyer (Zone 3), the safe-slot experiments (Zone 5). Zone 4 is Phase 1.5 in the vault and
 * says so. Panels whose figures no route serves keep their place and say "not measured" (CONTRACT_GAPS), never a sample value.
 */
export function Observatory() {
  const { caps } = useMe();
  const navigate = useNavigate();
  const days = m8Window.value;
  const compare = m8Compare.value;
  const highlight = m8Highlight.value;
  // always 2N days: the second half is the prior period of the compare bars and of the pulse deltas
  const waterfall = useQuery(waterfallQuery(days * 2));
  const [stepOpen, setStepOpen] = useState<number | null>(null);
  const [drawerStep, setDrawerStep] = useState<number | null>(null);

  // R5a M-5: the split is anchored on the server's window (its latest day), never on this browser's clock
  const now = useMemo(
    () => (waterfall.data === undefined ? new Date(0) : (windowAnchor(waterfall.data.cells) ?? new Date(0))),
    [waterfall.data],
  );
  const split = useMemo(
    () => (waterfall.data === undefined ? undefined : splitWindow(waterfall.data.cells, days, now)),
    [waterfall.data, days, now],
  );
  const current = useMemo(() => (split === undefined ? undefined : summarize(split.current)), [split]);
  const prior = useMemo(() => (split === undefined ? undefined : summarize(split.prior)), [split]);
  const canM7 = caps.has('LG_AGGREGATE_READ');
  // the mockup's "UPDATED 2m AGO": minutes since the server's answer (re-read at every render of a new answer)
  const updated =
    waterfall.dataUpdatedAt > 0
      ? `${String(Math.max(0, Math.round((Date.now() - waterfall.dataUpdatedAt) / 60_000)))}m AGO`
      : '—';

  const openLookingGlass = (subject: string | undefined, label: string) => {
    m7Cohort.value = subject === undefined ? null : { subject, label };
    void navigate({ to: '/m7' });
  };

  return (
    <section
      class="module-view is-active"
      id="viewModule8"
      aria-label="Module 8: Behavioral Intelligence and Attention Observatory"
    >
      <div class="filter-ribbon" role="region" aria-label="Global Observatory filters">
        <div class="filter-controls">
          <div class="filter-group">
            <span class="filter-label mono">WINDOW</span>
            <div class="seg-group" data-filter="window" role="group" aria-label="Window">
              {OBS_WINDOWS.map((w) => (
                <button
                  key={w}
                  type="button"
                  class={`seg-btn${w === days ? ' is-active' : ''}`}
                  aria-pressed={w === days}
                  onClick={() => {
                    m8Window.value = w;
                  }}
                >
                  {w}d
                </button>
              ))}
            </div>
          </div>
          <div class="filter-group">
            <span class="filter-label mono">LOCALE</span>
            <div class="seg-group" data-filter="locale" role="group" aria-label="Locale (not filterable yet)">
              {['All', 'AZ', 'RU', 'EN'].map((l, i) => (
                <button
                  key={l}
                  type="button"
                  class={`seg-btn${i === 0 ? ' is-active' : ''}`}
                  disabled
                  title="The ops-api has no locale cut of the funnel yet"
                >
                  {l}
                </button>
              ))}
            </div>
          </div>
          <div class="filter-group">
            <span class="filter-label mono">SURFACE</span>
            <select
              class="filter-select"
              id="surfaceFilter"
              aria-label="Surface filter (not filterable yet)"
              disabled
              title="The ops-api has no surface cut of the funnel yet"
            >
              <option value="all">All Surfaces</option>
            </select>
          </div>
          <div class="filter-group">
            <span class="filter-label mono">COMPARE</span>
            <button
              type="button"
              class="compare-toggle"
              id="compareToggle"
              aria-pressed={compare}
              onClick={() => {
                m8Compare.value = !compare;
              }}
            >
              <span class="compare-swatch" aria-hidden="true" />
              <span id="compareToggleLabel">{compare ? 'vs. Prior Period' : 'Off'}</span>
            </button>
          </div>
        </div>
        <div class="compliance-stamp mono">
          <span class="status-dot status-dot--emerald" aria-hidden="true" />
          <span>1P TELEMETRY &middot; {kLabel(waterfall.data)} &middot; ZERO STORAGE</span>
        </div>
      </div>

      <div class="workspace-pad">
        <div class="module-head">
          <div>
            <div class="module-kicker mono">MODULE 08 &middot; BEHAVIORAL INTELLIGENCE &middot; ADR-12</div>
            <h1 class="module-title">Attention Observatory</h1>
          </div>
          <div class="module-head-meta">
            <span class="meta-pill mono" id="m8CohortSummary">
              {/* the drawn "n = … ENGAGED SESSIONS": the server counts no sessions (its step-1 figure is Σ daily actors), so the value is not measured (H-3R) */}
              n = NOT MEASURED ENGAGED SESSIONS &middot; {days}D &middot; UPDATED {updated}
            </span>
            {canM7 ? (
              <button
                type="button"
                class="btn-neutral btn-xs"
                id="m8JumpM7Btn"
                onClick={() => openLookingGlass(undefined, '')}
              >
                <span>Open Looking Glass (M7)</span>
                <span aria-hidden="true">&rarr;</span>
              </button>
            ) : null}
          </div>
        </div>

        <section class="pulse-slab" aria-label="Zone 1: Executive Attention Pulse">
          {waterfall.isPending ? (
            <Loading what="the funnel pulse" />
          ) : waterfall.isError ? (
            <ProblemNote error={waterfall.error} onRetry={() => void waterfall.refetch()} />
          ) : (
            <PulseGrid answer={waterfall.data} days={days} now={now} highlight={highlight} />
          )}
        </section>

        <section class="editorial-slab" aria-labelledby="z2Title">
          <div class="slab-header">
            <div>
              <div class="slab-kicker mono">ZONE 02 &middot; STAGE 0&ndash;8 CONVERSION PHYSICS</div>
              <h2 class="slab-title" id="z2Title">
                9-Step Full-Funnel Drop-Off Waterfall &amp; DVLS Leak Bar
              </h2>
            </div>
            <div class="slab-header-right">
              <div class="legend-strip mono">
                <span class="legend-item">
                  <i class="swatch swatch--ink" />
                  Current
                </span>
                <span class={`legend-item${compare ? '' : ' is-hidden'}`} id="compareLegendItem">
                  <i class="swatch swatch--cobalt" />
                  Prior Period
                </span>
                <span class="legend-item" title="Step targets: not measured by the server yet">
                  <i class="swatch swatch--dashed" />
                  Target
                </span>
              </div>
              <div
                class="dvls-total-chip mono"
                id="dvlsTotalChip"
                title="No DVLS ($/mo leaked) read exists on the ops-api yet"
              >
                RECOVERABLE DVLS: NOT MEASURED
              </div>
            </div>
          </div>
          <p class="slab-hint">
            Click any funnel step row to open the 620px Micro-Friction Decomposition Drawer and jump directly
            into Module 7 Looking Glass.
          </p>
          {current === undefined ? (
            waterfall.isError ? null : (
              <Loading what="the waterfall" />
            )
          ) : (
            <div class="waterfall-list" id="waterfallList" role="group" aria-label="Funnel steps">
              {current.map((step) => (
                <WaterfallRow
                  key={step.ordinal}
                  step={step}
                  prior={prior?.[step.ordinal - 1]}
                  compare={compare}
                  highlighted={
                    highlight !== null && step.ordinal >= highlight[0] && step.ordinal <= highlight[1]
                  }
                  onOpen={() => {
                    setDrawerStep(step.ordinal);
                    setStepOpen(step.ordinal);
                  }}
                />
              ))}
            </div>
          )}
          {waterfall.data !== undefined && waterfall.data.unmapped_steps.length > 0 ? (
            <Note>Unmapped steps (no event name yet): {waterfall.data.unmapped_steps.join(', ')}</Note>
          ) : null}
        </section>

        <DualBuyerLens days={days} />

        <section class="editorial-slab" aria-labelledby="z4Title">
          <ZoneFour />
        </section>

        <section class="editorial-slab" aria-labelledby="z5Title">
          <Experiments canWork={caps.has('EXPERIMENT_WORK')} />
        </section>
      </div>

      <Drawer
        open={stepOpen !== null}
        kicker={
          drawerStep === null ? '' : `STEP ${stepNum(drawerStep)} MICRO-FRICTION DECOMPOSITION · MODULE 08`
        }
        title={drawerStep === null ? '' : stepLabel(drawerStep)}
        onClose={() => setStepOpen(null)}
        footer={
          drawerStep === null ? null : (
            <>
              <div class="drawer-footer-left">
                <span class="mono muted-xs">{kLabel(waterfall.data)} &middot; RAW EXPORT 403</span>
              </div>
              {canM7 ? (
                <button
                  type="button"
                  class="btn-ink"
                  id="drawerJumpLookingGlassBtn"
                  // a step no feedback subject speaks for (landing, account, submission) has no cohort to open: drawn, disabled
                  disabled={SUBJECT_OF_STEP[drawerStep] === undefined}
                  title={
                    SUBJECT_OF_STEP[drawerStep] === undefined
                      ? 'No Looking Glass subject speaks for this step'
                      : undefined
                  }
                  onClick={() => {
                    setStepOpen(null);
                    openLookingGlass(
                      SUBJECT_OF_STEP[drawerStep],
                      `Step ${stepNum(drawerStep)} · ${stepLabel(drawerStep)} · ${SUBJECT_OF_STEP[drawerStep] ?? ''}`,
                    );
                  }}
                >
                  Inspect Cohort in Looking Glass &#8599;
                </button>
              ) : null}
            </>
          )
        }
      >
        {drawerStep !== null && split !== undefined && current !== undefined ? (
          <StepDecomposition step={current[drawerStep - 1]} />
        ) : null}
      </Drawer>
    </section>
  );
}

function PulseGrid({
  answer,
  days,
  now,
  highlight,
}: {
  readonly answer: WaterfallAnswer;
  readonly days: number;
  readonly now: Date;
  readonly highlight: readonly [number, number] | null;
}) {
  const { current, prior } = splitWindow(answer.cells, days, now);
  return (
    <div class="pulse-grid" id="m8PulseGrid">
      {PULSE_CELLS.map((cell) => {
        const span = cell.span;
        if (span === null)
          return (
            <div key={cell.label} class="pulse-cell" data-testid="pulse-not-measured">
              <span class="pulse-label mono">{cell.label}</span>
              <div class="pulse-val-row">
                <div class="pulse-val-left">
                  <span class="pulse-val mono">—</span>
                  <span class="delta-chip delta-chip--neutral mono">NOT MEASURED</span>
                </div>
              </div>
            </div>
          );
        const [from, to] = span;
        const cur = stepRatio(current, from, to);
        const before = stepRatio(prior, from, to);
        const delta = deltaPp(cur.pct, before.pct);
        const tone = delta === null ? 'neutral' : delta >= 0 ? 'emerald' : 'crimson';
        const isHi = highlight !== null && highlight[0] === from && highlight[1] === to;
        return (
          <button
            key={cell.label}
            type="button"
            class={`pulse-cell${isHi ? ' is-highlighted' : ''}`}
            aria-pressed={isHi}
            title={`Steps ${stepNum(from)} → ${stepNum(to)}: Σ daily actors over days on which both steps are exposed${cur.partial ? ' (some k<5 days skipped)' : ''}. Click to highlight them in Zone 2.`}
            onClick={() => {
              m8Highlight.value = isHi ? null : [from, to];
            }}
          >
            <span class="pulse-label mono">{cell.label}</span>
            <div class="pulse-val-row">
              <div class="pulse-val-left">
                <span class="pulse-val mono">{cur.pct === null ? '—' : `${cur.pct.toFixed(1)}%`}</span>
                <span class={`delta-chip delta-chip--${tone} mono`}>
                  {delta === null ? (cur.partial ? 'k<5' : 'NO PRIOR') : formatDelta(delta)}
                </span>
              </div>
              <Sparkline points={cur.series} tone={tone === 'neutral' ? 'ink' : tone} />
            </div>
          </button>
        );
      })}
    </div>
  );
}

function WaterfallRow({
  step,
  prior,
  compare,
  highlighted,
  onOpen,
}: {
  readonly step: StepSummary;
  readonly prior: StepSummary | undefined;
  readonly compare: boolean;
  readonly highlighted: boolean;
  readonly onOpen: () => void;
}) {
  const leak = leakOf(step);
  const pct = step.pctOfFirst ?? 0;
  const allSuppressed = step.measured && step.exposedDays === 0 && step.suppressedDays > 0;
  return (
    <button
      type="button"
      class={`wf-row${highlighted ? ' is-span-highlight' : ''}`}
      data-wf-idx={step.ordinal - 1}
      onClick={onOpen}
    >
      <div class="wf-step-info">
        <span class="wf-step-num mono">{stepNum(step.ordinal)}.</span>
        <span class="wf-step-name">{step.label}</span>
      </div>
      <div class="wf-bar-track">
        <div class="wf-bar-bg">
          <Bar class="wf-bar-fill" pct={pct} />
          {/* R5a M-13: the drawn target marker keeps its place; no step target is served, so it is drawn muted and says so below */}
          <div class={`wf-target-marker ${styles.targetUnmeasured}`} aria-hidden="true" />
        </div>
        {compare ? (
          <div class="wf-compare-bg">
            <Bar class="wf-compare-fill" pct={prior?.pctOfFirst ?? 0} />
          </div>
        ) : null}
      </div>
      <div class="wf-metrics mono">
        <span class="wf-pct">{step.pctOfFirst === null ? '—' : `${step.pctOfFirst.toFixed(1)}%`}</span>
        <span class="wf-count" data-testid="wf-target">
          target: not measured
        </span>
        <span class="wf-count">
          {!step.measured ? 'NOT MEASURED' : allSuppressed ? 'k<5' : `n=${nf.format(step.actors)} actor-days`}
        </span>
      </div>
      <div class="wf-leak-col">
        <span class={`leak-pill leak-pill--${leak.tone} mono`}>
          {leak.text}
          {step.measured && step.suppressedDays > 0 && !allSuppressed ? ' · PARTIAL' : ''}
        </span>
        <span class="wf-chevron" aria-hidden="true">
          &#8250;
        </span>
      </div>
    </button>
  );
}

function StepDecomposition({ step }: { readonly step: StepSummary | undefined }) {
  // the drawn drawer (intelligence.js openM8StepDrawer): retention / count is the server's; every other figure is not served yet (C-2)
  const kpi = (label: string, value: string, testId?: string) => (
    <div class="drawer-kpi-box" data-testid={testId}>
      <div class="drawer-kpi-label mono">{label}</div>
      <div class="drawer-kpi-val mono">{value}</div>
    </div>
  );
  const retention =
    step === undefined || !step.measured || step.pctOfFirst === null
      ? 'NOT MEASURED'
      : `${step.pctOfFirst.toFixed(1)}% (n=${nf.format(step.actors)} actor-days)`;
  return (
    <>
      <div class="drawer-kpi-row">
        {kpi('RETENTION / COUNT', retention)}
        {kpi('VELOCITY (p50 / p90)', 'NOT MEASURED', 'drawer-not-measured')}
        {kpi('HTI ≥ 35 / DVLS', 'NOT MEASURED', 'drawer-not-measured')}
      </div>
      <div>
        <h3 class="drawer-section-title mono">Drop-Off Decomposition (WebView / Locale / Bank BIN)</h3>
        <NotMeasured what="The drop-off split by WebView, locale and bank BIN" />
      </div>
      <div>
        <h3 class="drawer-section-title mono">Active Engaged Dwell Comparison (AET)</h3>
        <div class="dwell-compare-grid">
          {kpi('MEDIAN DWELL BEFORE EXIT', 'NOT MEASURED', 'drawer-not-measured')}
          {kpi('MEDIAN DWELL BEFORE ADVANCE', 'NOT MEASURED', 'drawer-not-measured')}
        </div>
      </div>
      <div>
        <h3 class="drawer-section-title mono">Correlated Doc 11 Layer 0 Implicit Signals (Zero PII)</h3>
        <NotMeasured what="The Layer 0 implicit signals correlated with this step" />
      </div>
    </>
  );
}

/** The mockup's fixed rows of the parent lens (intelligence.js PARENT_BLOCKS_BASE / AZ_BANKS_BASE): the pay. page blocks and the AZ issuers. */
const PARENT_BLOCKS = [
  ['01', 'Identity & Child Name'],
  ['02', 'Uni List & Rəsmi Mənbə'],
  ['03', 'EUR / ≈AZN VAT Ledger'],
  ['04', '4-Pt Reassurance Accordion'],
  ['05', 'VÕS § 53 & <18 Waivers'],
  ['06', 'Apple/Google Pay & Card'],
] as const;
const AZ_ISSUERS = ['Birbank (Kapital)', 'ABB (IBAR)', 'Pasha Bank', 'LeoBank'] as const;

const NM = () => <td class="num cohort-cell--masked">not measured</td>;

/**
 * Zone 3 as drawn (mockup `section.split-lens-grid`): the student lens (voice survival + EB-ACB, vault document stall, Mode A install rail)
 * and the parent lens (6-block strip, CB-02 issuer recovery), each block in its place with its drawn title and chip; none of their figures is
 * served yet (C-2/C-3), so each says "not measured". Below, docs/08 Zone 3's "Top 6 Conversion Killers" panel (binding text, not drawn in
 * the mockup) from `GET /observatory/killers`, transitions named by the server's own event names.
 */
function DualBuyerLens({ days }: { readonly days: number }) {
  const killers = useQuery(killersQuery(days));
  const eventOf = (ordinal: number) => WATERFALL_STEPS.find((s) => s.ordinal === ordinal)?.eventName ?? '';
  return (
    <>
      <section class="split-lens-grid" aria-label="Zone 3: Dual-Buyer Attention and Handoff Split Lens">
        <article class="editorial-slab slab-student">
          <div class="slab-header slab-header--compact">
            <div>
              <div class="slab-kicker mono">ZONE 03A &middot; STUDENT LENS</div>
              <h2 class="slab-title">Student Attention &amp; Momentum</h2>
            </div>
            <span class="lens-tag lens-tag--student mono">S1 &middot; S5 &middot; S6</span>
          </div>
          <div class="sub-block">
            <div class="sub-block-head">
              <h3 class="sub-block-title">Voice / Chat Survival Histogram (15s Buckets)</h3>
              <span class="eb-acb-chip mono" id="ebAcbReadout">
                EB-ACB: NOT MEASURED
              </span>
            </div>
            <NotMeasured what="The 15-second voice / chat survival buckets" />
          </div>
          <div class="hairline-sep" aria-hidden="true" />
          <div class="sub-block">
            <div class="sub-block-head">
              <h3 class="sub-block-title">Stage 5 Vault Document-Stall Walls (Median Pending Hours)</h3>
              {/* R5a N-11: the drawn words, presented as inert (no bars are measured to click; pending founder ruling) */}
              <span
                class="mono muted-xs"
                aria-disabled="true"
                title="Inert: the bars are not measured yet"
                data-testid="inert-hint"
              >
                Click bar &rarr; M7
              </span>
            </div>
            <NotMeasured what="Median pending hours per document type" />
          </div>
          <div class="hairline-sep" aria-hidden="true" />
          <div class="sub-block">
            <div class="sub-block-head">
              <h3 class="sub-block-title">Bridge 3 &middot; Mode A Chrome Co-Pilot Install Rail</h3>
              <span class="mono muted-xs" id="dsciBridge3Badge">
                DSCI-3: NOT MEASURED
              </span>
            </div>
            <NotMeasured what="Link sent → CWS install → panel login → portal submit" />
          </div>
        </article>

        <article class="editorial-slab slab-parent">
          <div class="slab-header slab-header--compact">
            <div>
              <div class="slab-kicker mono">ZONE 03B &middot; PARENT LENS &middot; pay.prometheus.app</div>
              <h2 class="slab-title">Parent Trust &amp; Hesitation</h2>
            </div>
            <span class="lens-tag lens-tag--parent mono" id="phmSummaryBadge">
              PHM NOT MEASURED
            </span>
          </div>
          <div class="sub-block">
            <div class="sub-block-head">
              <h3 class="sub-block-title">6-Block Checkout Reach / Dwell / Expand / Exit Strip</h3>
              <span class="mono muted-xs">PTN ZERO-PII COUNTERS</span>
            </div>
            <div
              class="parent-blocks-table-wrap table-scroll"
              tabIndex={0}
              role="region"
              aria-label="6-block checkout strip"
            >
              <table class="swiss-table swiss-table--compact" data-testid="parent-blocks">
                <thead>
                  <tr>
                    <th>Block</th>
                    <th class="num">Reach</th>
                    <th class="num">Dwell</th>
                    <th class="num">Expand</th>
                    <th class="num">Exit</th>
                  </tr>
                </thead>
                <tbody>
                  {PARENT_BLOCKS.map(([id, name]) => (
                    <tr key={id}>
                      <td>
                        <span class="mono muted-xs">{id}.</span> {name}
                      </td>
                      <NM />
                      <NM />
                      <NM />
                      <NM />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div class="hairline-sep" aria-hidden="true" />
          <div class="sub-block">
            <div class="sub-block-head">
              <h3 class="sub-block-title">CB-02 &middot; AZ Issuer Bank Soft-Decline Recovery</h3>
              <span class="semantic-pill semantic-pill--neutral mono" id="cb02StatusBadge">
                Pre-CB-02 NOT MEASURED
              </span>
            </div>
            <div
              class="bank-table-wrap table-scroll"
              tabIndex={0}
              role="region"
              aria-label="AZ issuer bank recovery"
            >
              <table class="swiss-table swiss-table--compact" data-testid="az-banks">
                <thead>
                  <tr>
                    <th>AZ Issuer BIN</th>
                    <th class="num">1st-Try OK</th>
                    <th class="num">30m Retry Rec.</th>
                    <th class="num">WA Concierge</th>
                  </tr>
                </thead>
                <tbody>
                  {AZ_ISSUERS.map((bank) => (
                    <tr key={bank}>
                      <td>
                        <strong>{bank}</strong>
                      </td>
                      <NM />
                      <NM />
                      <NM />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </article>
      </section>

      <section class="editorial-slab" aria-labelledby="z3KillersTitle">
        <div class="slab-header slab-header--compact">
          <div>
            <div class="slab-kicker mono">ZONE 03 &middot; DOCS/08 MODULE 8 &middot; Σ DAILY ACTORS</div>
            <h2 class="slab-title" id="z3KillersTitle">
              Top 6 Baku/CIS Conversion Killers
            </h2>
          </div>
          <span class="mono muted-xs">
            {killers.data?.partial === true ? 'PARTIAL · k<5 DAYS SKIPPED' : ''}
          </span>
        </div>
        {killers.isPending ? (
          <Loading what="the conversion killers" />
        ) : killers.isError ? (
          <ProblemNote error={killers.error} onRetry={() => void killers.refetch()} />
        ) : killers.data.killers.length === 0 ? (
          <Note>No step lost actors in this window.</Note>
        ) : (
          <div class="table-scroll" tabIndex={0} role="region" aria-label="Top 6 conversion killers">
            <table class="swiss-table swiss-table--compact">
              <thead>
                <tr>
                  <th>Transition (server events)</th>
                  <th class="num">From</th>
                  <th class="num">To</th>
                  <th class="num">Lost</th>
                  <th class="num">Drop</th>
                </tr>
              </thead>
              <tbody>
                {killers.data.killers.map((k) => (
                  <tr key={`${String(k.from_step)}-${String(k.to_step)}`}>
                    <td class="mono">
                      {stepNum(k.from_step)}&rarr;{stepNum(k.to_step)} &middot; {eventOf(k.from_step)} &rarr;{' '}
                      {eventOf(k.to_step)}
                    </td>
                    <td class="num">{nf.format(k.from_actors)}</td>
                    <td class="num">{nf.format(k.to_actors)}</td>
                    <td class="num">{nf.format(k.dropped_actors)}</td>
                    <td
                      class={`num${k.drop_pct >= 30 ? ' exit-high' : k.drop_pct >= 15 ? ' exit-warn' : ''}`}
                    >
                      {k.drop_pct.toFixed(1)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

/** The drawn column headers of Zone 4 (mockup `#z4PanelMatrix`, `#z4PanelCohorts`). */
const MATRIX_HEADERS = [
  'Creative Hook / Source (utm_content)',
  'Visits',
  'Engaged %',
  'Call Done',
  'Paid %',
  'RPEV',
  'CAC-Hook',
  'Net EUR',
  'Verdict',
] as const;
const COHORT_HEADERS = ['Cohort Week', 'n (Actors)', 'D0', 'D1', 'D3', 'D7', 'D14', 'D30'] as const;

function ZoneFour() {
  const [tab, setTab] = useState<'matrix' | 'cohorts'>('matrix');
  const tabs = useRef<Record<string, HTMLButtonElement | null>>({});
  const select = (next: 'matrix' | 'cohorts') => {
    setTab(next);
    tabs.current[next]?.focus();
  };
  return (
    <>
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">
            ZONE 04 &middot; ATTRIBUTION &amp; RETENTION &middot; k&ge;5 ENFORCED
          </div>
          <h2 class="slab-title" id="z4Title">
            Acquisition Hook-to-Revenue Matrix &amp; Weekly Cohorts
          </h2>
        </div>
        <div
          class="inner-tabs"
          role="tablist"
          aria-label="Zone 4 view switch"
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft')
              select(tab === 'matrix' ? 'cohorts' : 'matrix');
          }}
        >
          {(
            [
              ['matrix', 'Hook-to-Revenue Matrix'],
              ['cohorts', 'Weekly Retention Cohorts'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              ref={(el) => {
                tabs.current[key] = el;
              }}
              type="button"
              class={`inner-tab${tab === key ? ' is-active' : ''}`}
              id={key === 'matrix' ? 'z4TabMatrix' : 'z4TabCohorts'}
              role="tab"
              aria-selected={tab === key}
              aria-controls={key === 'matrix' ? 'z4PanelMatrix' : 'z4PanelCohorts'}
              tabIndex={tab === key ? 0 : -1}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div
        class="z4-panel is-active"
        id="z4PanelMatrix"
        role="tabpanel"
        aria-labelledby="z4TabMatrix"
        hidden={tab !== 'matrix'}
      >
        <div class="table-scroll" tabIndex={0} role="region" aria-label="Hook-to-revenue matrix">
          <table class="swiss-table" data-testid="hook-matrix">
            <thead>
              <tr>
                {MATRIX_HEADERS.map((h, i) => (
                  <th key={h} class={i === 0 || i === MATRIX_HEADERS.length - 1 ? undefined : 'num'}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colSpan={MATRIX_HEADERS.length} class="cohort-cell--masked">
                  Phase 1.5 (docs/08 Module 8 Zone 4): not measured.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div
        class="z4-panel"
        id="z4PanelCohorts"
        role="tabpanel"
        aria-labelledby="z4TabCohorts"
        hidden={tab !== 'cohorts'}
      >
        <div class="cohort-note-bar">
          <span class="mono">SQL GUARD: HAVING COUNT(DISTINCT actor_key) &gt;= 5</span>
          <span>
            Monochromatic active-applicant retention from OTP verification. Cells with fewer than 5 unique
            actors are masked at query level (GDPR Recital 26).
          </span>
        </div>
        <div class="table-scroll" tabIndex={0} role="region" aria-label="Weekly retention cohorts">
          <table class="swiss-table cohort-table" data-testid="cohort-table">
            <thead>
              <tr>
                {COHORT_HEADERS.map((h, i) => (
                  <th key={h} class={i === 0 ? undefined : 'num'}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colSpan={COHORT_HEADERS.length} class="cohort-cell--masked">
                  Phase 1.5 (docs/08 Module 8 Zone 4): not measured.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

const EXPERIMENT_TONE: Readonly<Record<Experiment['status'], string>> = {
  DRAFT: 'neutral',
  RUNNING: 'cobalt',
  STOPPED: 'neutral',
  HALTED: 'crimson',
};
const HALT_TEXT: Readonly<Record<NonNullable<Experiment['halt_reason']>, string>> = {
  SRM: 'The split between the variants was not even, so no comparison would be valid.',
  ABANDONMENT: 'More people gave up in a variant than in the control.',
  BREAKER: 'An economics circuit breaker went red.',
};

/** Why and when the server stopped an experiment, with the figures of the rule as it recorded them. */
function HaltNote({ experiment: e }: { readonly experiment: Experiment }) {
  const stats = Object.entries(e.halt_stats ?? {});
  return (
    <div class={styles.halt} data-testid="exp-halt">
      <p>
        <strong>Halted automatically {e.halted_at == null ? '' : utc(e.halted_at)}.</strong>{' '}
        {e.halt_reason == null ? 'Reason: not measured.' : HALT_TEXT[e.halt_reason]} Everyone sees the
        control.
      </p>
      {stats.length === 0 ? null : (
        <dl class="mono">
          {stats.map(([k, v]) => (
            <div key={k}>
              <dt>{k.replaceAll('_', ' ')}</dt>
              <dd>{typeof v === 'object' ? v.join(', ') : String(v)}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function Experiments({ canWork }: { readonly canWork: boolean }) {
  const list = useQuery(experimentsQuery);
  const [editing, setEditing] = useState<Experiment | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">
            ZONE 05 &middot; SAFE A/B LEDGER &middot; DB LOCKED 9 LEGAL SURFACES
          </div>
          <h2 class="slab-title" id="z5Title">
            Active Experiments &amp; Tuning Ledger
          </h2>
        </div>
        <div class="slab-header-right">
          <span class="locked-chip mono" title="chk_experiment_safe_slot_prefix enforced in PostgreSQL">
            <LockIcon />
            <span>9 LEGAL SURFACES DB-LOCKED</span>
          </span>
        </div>
      </div>
      {list.isPending ? (
        <Loading what="the experiments" />
      ) : list.isError ? (
        <ProblemNote error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.experiments.length === 0 ? (
        <Note>No safe-slot experiment exists yet.</Note>
      ) : (
        <div class="exp-grid" id="expGrid">
          {list.data.experiments.map((e) => (
            <article class="exp-card" key={e.experiment_key} data-testid="exp-card">
              <div class="exp-card-top">
                <span class="exp-id mono">{e.experiment_key}</span>
                {/* the drawn pill is the confidence ("RUNNING · 92.8% conf"): no route computes one (C-4) */}
                <span class={`semantic-pill semantic-pill--${EXPERIMENT_TONE[e.status]} mono`}>
                  {e.status === 'RUNNING' ? 'RUNNING · CONF NOT MEASURED' : e.status}
                </span>
              </div>
              <div>
                {/* R5a N-12: the drawn title slot; the server records no experiment title */}
                <h3 class="exp-title" data-testid="exp-title">
                  <span class="muted-xs mono">TITLE NOT MEASURED</span>
                </h3>
                <div class="exp-slot mono">{e.slot_key}</div>
              </div>
              <div class="exp-bars mono">
                {(['Control', 'Variant B'] as const).map((arm) => (
                  <div class="exp-bar-row" key={arm}>
                    <span>{arm}</span>
                    <div class="exp-bar-track" />
                    <span>not measured</span>
                  </div>
                ))}
              </div>
              <div class="exp-stats-row mono">
                <span class="exp-stat-chip">Lift &mdash;</span>
                <span class="exp-stat-chip">n=&mdash;</span>
                <span class="exp-stat-chip">p = &mdash;</span>
                <span class="exp-stat-chip">SRM &mdash;</span>
              </div>
              <div class="exp-guardrails mono">
                <span>Lift, n, p-value and SRM: not measured</span>
                <span>Guardrails: not measured</span>
              </div>
              {e.status === 'HALTED' ? <HaltNote experiment={e} /> : null}
              <div class="exp-card-footer">
                <span class="mono muted-xs">HMAC-SHA256 Bucket</span>
                {e.status === 'STOPPED' || e.status === 'HALTED' ? (
                  <span class="exp-audit-stamp mono">Logged to admin_audit_log</span>
                ) : canWork ? (
                  <button
                    type="button"
                    class="btn-neutral btn-xs"
                    onClick={() => {
                      setEditing(e);
                      setOpen(true);
                    }}
                  >
                    {e.status === 'DRAFT' ? 'Start…' : 'Change / Stop…'}
                  </button>
                ) : null}
              </div>
            </article>
          ))}
        </div>
      )}
      {editing === null ? null : (
        // R5a H-1: one modal instance per experiment (a choice made for A never reaches B), and it resets at every opening
        <ExperimentModal
          key={editing.experiment_key}
          experiment={editing}
          open={open}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/**
 * The audit-logged experiment change (mockup graduation modal, `#graduateModalBackdrop`): the safe-slot box, the change, and the MANDATORY
 * audit justification (min 12 characters) the mockup draws. `PATCH /observatory/experiments/:key` takes no reason yet (CONTRACT_GAP C-4,
 * routed to builder): until it records one, the change stays disabled and says why (R5a H-4 option b) rather than writing an audit row
 * without a human justification. The modal is keyed by experiment and resets every time it opens (R5a H-1).
 */
export const EXPERIMENT_PATCH_TAKES_REASON = false;
/** The mockup graduation modal's nine hard-locked legal surfaces (intelligence.html `#graduateModal`), as drawn. */
export const LOCKED_SURFACES = [
  'VÕS § 53(4) Waiver & § 55 Email',
  '<18 Guardian Consent Gate',
  'No-Guarantee / Zero-Escrow Box',
  'EU AI Act Art. 50 Disclosures',
  'Scenario A/B/D Refund Clarity',
  'Option C Pricing & VAT Split',
  'Tier 2 Ad Consent Banner',
  'Mode B 1-Click Sign-Off',
  'AZ Ad Law No. 1281-IVQ Guard',
] as const;
export const MIN_JUSTIFICATION = 12;

export function ExperimentModal({
  experiment,
  open,
  onClose,
}: {
  readonly experiment: Experiment;
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const justificationRef = useRef<HTMLTextAreaElement>(null);
  const initialAction = experiment.status === 'DRAFT' ? 'RUNNING' : 'TRAFFIC';
  const [pct, setPct] = useState(String(experiment.traffic_pct));
  const [action, setAction] = useState<'RUNNING' | 'STOPPED' | 'TRAFFIC'>(initialAction);
  const [justification, setJustification] = useState('');
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: (body: { status?: 'RUNNING' | 'STOPPED'; traffic_pct?: number }) =>
      api.patch(apiPath`/api/v1/admin/observatory/experiments/${experiment.experiment_key}`, body),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: experimentsQuery.queryKey });
      onClose();
      showToast(
        `${experiment.experiment_key.toUpperCase()} UPDATED (admin_audit_log)`,
        action === 'STOPPED'
          ? 'Experiment stopped. A stopped experiment is final.'
          : `Traffic set to ${pct}%.`,
      );
    },
  });
  const { reset } = mutation;
  // every opening starts from this experiment's own state: never a choice, a figure or an error of an earlier opening
  useEffect(() => {
    if (!open) return;
    setPct(String(experiment.traffic_pct));
    setAction(initialAction);
    setJustification('');
    setError(null);
    reset();
  }, [open, experiment.traffic_pct, initialAction, reset]);
  const submit = () => {
    if (!EXPERIMENT_PATCH_TAKES_REASON) return;
    const n = Number(pct);
    if (justification.trim().length < MIN_JUSTIFICATION) {
      setError(`Please enter at least ${String(MIN_JUSTIFICATION)} characters of audit justification.`);
      return;
    }
    if (action !== 'STOPPED' && (!/^\d{1,3}$/.test(pct) || n < 0 || n > 100)) {
      setError('Traffic is a whole percent from 0 to 100.');
      return;
    }
    setError(null);
    mutation.mutate(
      action === 'STOPPED'
        ? { status: 'STOPPED' }
        : action === 'RUNNING'
          ? { status: 'RUNNING', traffic_pct: n }
          : { traffic_pct: n },
    );
  };
  return (
    <AuditModal
      open={open}
      onClose={onClose}
      kicker="AUDIT-LOGGED CHANGE · admin_audit_log"
      title={`${experiment.status === 'DRAFT' ? 'Start' : 'Update'} ${experiment.experiment_key}`}
      initialFocus={() => justificationRef.current}
      footer={
        <>
          <button type="button" class="btn-neutral" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            class="btn-ember"
            data-cta="primary"
            disabled={!EXPERIMENT_PATCH_TAKES_REASON || mutation.isPending}
            aria-describedby="expUnavailable"
            onClick={submit}
          >
            {mutation.isPending ? 'Applying…' : 'Confirm & Apply →'}
          </button>
        </>
      }
    >
      <div class="grad-summary-strip mono">
        <span>SLOT: {experiment.slot_key}</span>
        <span>LIFT: NOT MEASURED</span>
        <span>CONF: NOT MEASURED &middot; SRM NOT MEASURED</span>
      </div>
      <div class="locked-surfaces-box">
        <div class="locked-box-head mono">
          <span>&#10003; POSTGRES CHECK PASSED: chk_experiment_safe_slot_prefix</span>
          <span>9 HARD-LOCKED LEGAL SURFACES UNTOUCHED</span>
        </div>
        <ul class="locked-surfaces-list">
          {LOCKED_SURFACES.map((l, i) => (
            <li key={l}>
              {String(i + 1)}. {l}
            </li>
          ))}
        </ul>
      </div>
      {experiment.status === 'RUNNING' ? (
        <fieldset class="form-field">
          <legend class="mono form-label">CHANGE</legend>
          <label>
            <input
              type="radio"
              name={`exp-action-${experiment.experiment_key}`}
              checked={action === 'TRAFFIC'}
              onChange={() => setAction('TRAFFIC')}
            />{' '}
            Set traffic
          </label>
          <label>
            <input
              type="radio"
              name={`exp-action-${experiment.experiment_key}`}
              checked={action === 'STOPPED'}
              onChange={() => setAction('STOPPED')}
            />{' '}
            Stop (final)
          </label>
        </fieldset>
      ) : null}
      {action === 'STOPPED' ? null : (
        <div class="form-field">
          <label for="expTraffic" class="mono form-label">
            TRAFFIC % (0–100)
          </label>
          <input
            id="expTraffic"
            class="filter-select"
            inputMode="numeric"
            value={pct}
            onInput={(e) => setPct(e.currentTarget.value)}
          />
        </div>
      )}
      <div class="form-field">
        <label for="gradJustification" class="mono form-label">
          MANDATORY AUDIT JUSTIFICATION (MIN 12 CHARS)
        </label>
        <textarea
          ref={justificationRef}
          id="gradJustification"
          class="whisper-textarea filter-select"
          placeholder="e.g., 98.4% confidence over 14d (n=642), SRM OK, M7 CSAT +1.2pp, ElevenLabs burn down 19% on IG WebView."
          rows={3}
          maxLength={500}
          value={justification}
          onInput={(e) => setJustification(e.currentTarget.value)}
          aria-describedby={error === null ? undefined : 'gradError'}
        />
      </div>
      <div class="triage-empty" id="expUnavailable" data-testid="exp-unavailable">
        Not available yet: the ops-api does not record an audit justification with an experiment change, so
        changes stay disabled until it does.
      </div>
      {error !== null ? (
        <div class="form-error mono" id="gradError" role="alert">
          {error}
        </div>
      ) : mutation.isError ? (
        <OpsProblem error={mutation.error} />
      ) : null}
    </AuditModal>
  );
}
