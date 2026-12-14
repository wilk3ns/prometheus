import { useMutation, useQuery, useQueryClient } from '@tanstack/preact-query';
import { useNavigate } from '@tanstack/react-router';
import { apiPath } from '@prometheus/api-client';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import {
  dualBuyerQuery,
  experimentsQuery,
  killersQuery,
  waterfallQuery,
  type Experiment,
  type WaterfallAnswer,
} from '../../data';
import { LockIcon, Sparkline } from '../../mockup/icons';
import { showToast } from '../../toast';
import { AuditModal, Bar, Drawer } from '../../ui/overlays';
import { Loading, NotMeasured, Note, ProblemNote } from '../../ui/states';
import { OBS_WINDOWS, SUBJECT_OF_STEP, m7Cell, m7Cohort, m8Compare, m8Highlight, m8Window } from '../state';
import {
  PULSE_CELLS,
  windowAnchor,
  deltaPp,
  formatDelta,
  formatEurCents,
  leakOf,
  nf,
  splitWindow,
  stepLabel,
  stepNum,
  stepRatio,
  summarize,
  type StepSummary,
} from './model';
import { EXPERIMENT_PROTECTED_FRAGMENTS, EXPERIMENT_SAFE_SLOT_PREFIXES } from './slots';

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
  const updated =
    waterfall.dataUpdatedAt > 0
      ? new Date(waterfall.dataUpdatedAt).toISOString().slice(11, 16) + ' UTC'
      : '—';

  const openLookingGlass = (subject: string | undefined, label: string) => {
    m7Cell.value = null;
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
              n = {current === undefined ? '—' : nf.format(current[0]?.actors ?? 0)} ENGAGED (Σ DAILY)
              &middot; {days}D &middot; UPDATED {updated}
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
                9-Step Full-Funnel Drop-Off Waterfall &amp; Leak Bar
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
            Click any funnel step row to open its daily decomposition and jump into Module 7 Looking Glass for
            that cohort.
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

        <DualBuyerLens days={days} canFinance={caps.has('OBS_FINANCE_READ')} />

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
              {canM7 && SUBJECT_OF_STEP[drawerStep] !== undefined ? (
                <button
                  type="button"
                  class="btn-ink"
                  id="drawerJumpLookingGlassBtn"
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
          <StepDecomposition step={current[drawerStep - 1]} cells={split.current} ordinal={drawerStep} />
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
  const allSuppressed = step.exposedDays === 0 && step.suppressedDays > 0;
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
        </div>
        {compare ? (
          <div class="wf-compare-bg">
            <Bar class="wf-compare-fill" pct={prior?.pctOfFirst ?? 0} />
          </div>
        ) : null}
      </div>
      <div class="wf-metrics mono">
        <span class="wf-pct">{step.pctOfFirst === null ? '—' : `${step.pctOfFirst.toFixed(1)}%`}</span>
        <span class="wf-count">{allSuppressed ? 'k<5' : `n=${nf.format(step.actors)}`}</span>
      </div>
      <div class="wf-leak-col">
        <span class={`leak-pill leak-pill--${leak.tone} mono`}>
          {leak.text}
          {step.suppressedDays > 0 && !allSuppressed ? ' · PARTIAL' : ''}
        </span>
        <span class="wf-chevron" aria-hidden="true">
          &#8250;
        </span>
      </div>
    </button>
  );
}

function StepDecomposition({
  step,
  cells,
  ordinal,
}: {
  readonly step: StepSummary | undefined;
  readonly cells: WaterfallAnswer['cells'];
  readonly ordinal: number;
}) {
  const days = cells.filter((c) => c.step === ordinal).sort((a, b) => (a.day < b.day ? 1 : -1));
  return (
    <>
      <div class="drawer-kpi-row">
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">RETENTION / COUNT</div>
          <div class="drawer-kpi-val mono">
            {step?.pctOfFirst === null || step === undefined ? '—' : `${step.pctOfFirst.toFixed(1)}%`} (n=
            {nf.format(step?.actors ?? 0)})
          </div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">LOST FROM PREVIOUS STEP</div>
          <div class="drawer-kpi-val mono">
            {step?.dropFromPrevPct === null || step === undefined
              ? '—'
              : `${step.dropFromPrevPct.toFixed(1)}%`}
          </div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">DAYS EXPOSED / k&lt;5</div>
          <div class="drawer-kpi-val mono">
            {step?.exposedDays ?? 0} / {step?.suppressedDays ?? 0}
          </div>
        </div>
      </div>
      <div>
        <h3 class="drawer-section-title mono">Daily Retention From the Previous Step (server figure)</h3>
        {days.length === 0 ? (
          <Note>No event reached this step in the window.</Note>
        ) : (
          <div class="decomp-list">
            {days.map((c) => (
              <div class="decomp-row" key={c.day}>
                <span>{c.day}</span>
                <div class="decomp-track">
                  <Bar class="decomp-fill" pct={c.retention_from_prev_pct ?? 0} />
                </div>
                <span class="mono decomp-val">
                  {c.suppressed
                    ? 'k<5'
                    : c.retention_from_prev_pct === null
                      ? `n=${nf.format(c.distinct_actors ?? 0)}`
                      : `${c.retention_from_prev_pct.toFixed(1)}%`}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div>
        <h3 class="drawer-section-title mono">Velocity, Dwell &amp; Implicit Signals</h3>
        <NotMeasured what="Step velocity (p50/p90), AET dwell and the correlated Layer 0 signals" />
      </div>
    </>
  );
}

function DualBuyerLens({ days, canFinance }: { readonly days: number; readonly canFinance: boolean }) {
  const killers = useQuery(killersQuery(days));
  const buyers = useQuery({ ...dualBuyerQuery(days), enabled: canFinance });
  const rows = useMemo(() => {
    if (buyers.data === undefined) return [];
    return [...buyers.data.cells].sort((a, b) =>
      a.day < b.day ? 1 : a.day > b.day ? -1 : a.paid_by_role < b.paid_by_role ? -1 : 1,
    );
  }, [buyers.data]);
  return (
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
            <h3 class="sub-block-title">Top 6 Conversion Killers (Actors Lost per Step)</h3>
            <span class="mono muted-xs">
              {killers.data?.partial === true ? 'PARTIAL · k<5 DAYS SKIPPED' : 'Σ DAILY ACTORS'}
            </span>
          </div>
          {killers.isPending ? (
            <Loading what="the conversion killers" />
          ) : killers.isError ? (
            <ProblemNote error={killers.error} onRetry={() => void killers.refetch()} />
          ) : killers.data.killers.length === 0 ? (
            <Note>No step lost actors in this window.</Note>
          ) : (
            <div class="table-scroll">
              <table class="swiss-table swiss-table--compact">
                <thead>
                  <tr>
                    <th>Transition</th>
                    <th class="num">From</th>
                    <th class="num">To</th>
                    <th class="num">Lost</th>
                    <th class="num">Drop</th>
                  </tr>
                </thead>
                <tbody>
                  {killers.data.killers.map((k) => (
                    <tr key={`${String(k.from_step)}-${String(k.to_step)}`}>
                      <td>
                        <span class="mono muted-xs">
                          {stepNum(k.from_step)}&rarr;{stepNum(k.to_step)}.
                        </span>{' '}
                        {stepLabel(k.to_step)}
                      </td>
                      <td class="num">{nf.format(k.from_actors)}</td>
                      <td class="num">{nf.format(k.to_actors)}</td>
                      <td class="num">{nf.format(k.dropped_actors)}</td>
                      <td
                        class={`num${k.drop_pct >= 50 ? ' exit-high' : k.drop_pct >= 25 ? ' exit-warn' : ''}`}
                      >
                        {k.drop_pct.toFixed(1)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div class="hairline-sep" aria-hidden="true" />
        <div class="sub-block">
          <div class="sub-block-head">
            <h3 class="sub-block-title">
              Voice Survival &middot; Vault Doc-Stall &middot; Co-Pilot Install Rail
            </h3>
          </div>
          <NotMeasured what="15s voice survival + EB-ACB, Stage 5 document-stall hours and the Mode A install rail" />
        </div>
      </article>

      <article class="editorial-slab slab-parent">
        <div class="slab-header slab-header--compact">
          <div>
            <div class="slab-kicker mono">ZONE 03B &middot; PARENT LENS &middot; pay.</div>
            <h2 class="slab-title">Parent Trust &amp; Hesitation</h2>
          </div>
          <span class="lens-tag lens-tag--parent mono">PAID ORDERS BY BUYER</span>
        </div>
        <div class="sub-block">
          <div class="sub-block-head">
            <h3 class="sub-block-title">Paid Orders by Who Paid (Daily)</h3>
            <span class="mono muted-xs">{buyers.data === undefined ? '' : kLabel(buyers.data)}</span>
          </div>
          {!canFinance ? (
            <Note testId="restricted">
              Paid orders by buyer are a finance read (OBS_FINANCE_READ): not part of this role.
            </Note>
          ) : buyers.isPending ? (
            <Loading what="paid orders by buyer" />
          ) : buyers.isError ? (
            <ProblemNote error={buyers.error} onRetry={() => void buyers.refetch()} />
          ) : rows.length === 0 ? (
            <Note>No paid order in this window.</Note>
          ) : (
            <div class="parent-blocks-table-wrap table-scroll">
              <table class="swiss-table swiss-table--compact">
                <thead>
                  <tr>
                    <th>Day</th>
                    <th>Paid by</th>
                    <th class="num">Orders</th>
                    <th class="num">Gross</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={`${r.day}-${r.paid_by_role}`}>
                      <td class="mono">{r.day}</td>
                      <td>{r.paid_by_role}</td>
                      <td class="num">
                        {r.suppressed || r.paid_orders === null ? 'k<5' : nf.format(r.paid_orders)}
                      </td>
                      <td class="num">
                        {r.suppressed || r.gross_eur_cents === null
                          ? 'k<5'
                          : formatEurCents(r.gross_eur_cents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div class="hairline-sep" aria-hidden="true" />
        <div class="sub-block">
          <div class="sub-block-head">
            <h3 class="sub-block-title">6-Block Checkout Strip &middot; CB-02 AZ Issuer Recovery</h3>
            <span class="mono muted-xs">PTN ZERO-PII COUNTERS</span>
          </div>
          <NotMeasured what="The pay. block reach/dwell/expand/exit strip and the CB-02 issuer-BIN recovery table" />
        </div>
      </article>
    </section>
  );
}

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
          <div class="slab-kicker mono">ZONE 04 &middot; ATTRIBUTION &amp; RETENTION &middot; PHASE 1.5</div>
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
        <Note>
          The hook-to-revenue matrix (utm_content / IELTS QR / Wiki slug → RPEV, CAC-Hook, net EUR) is Phase
          1.5 (docs/08 Module 8 Zone 4).
        </Note>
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
            Weekly retention cohorts are Phase 1.5 (docs/08 Module 8 Zone 4): their views exist and have no
            reader yet.
          </span>
        </div>
      </div>
    </>
  );
}

const slotPrefixOf = (slot: string): string => slot.split('.')[0] ?? slot;

function Experiments({ canWork }: { readonly canWork: boolean }) {
  const list = useQuery(experimentsQuery);
  const [editing, setEditing] = useState<Experiment | null>(null);
  const [open, setOpen] = useState(false);
  const running = list.data?.experiments.filter((e) => e.status === 'RUNNING').length ?? 0;
  return (
    <>
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">ZONE 05 &middot; SAFE A/B LEDGER &middot; DB-LOCKED SAFE SLOTS</div>
          <h2 class="slab-title" id="z5Title">
            Active Experiments &amp; Tuning Ledger
          </h2>
        </div>
        <div class="slab-header-right">
          <span class="locked-chip mono" title="chk_experiment_safe_slot_prefix enforced in PostgreSQL">
            <LockIcon />
            <span>{running} RUNNING &middot; SAFE SLOTS DB-LOCKED</span>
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
            <article class="exp-card" key={e.experiment_key}>
              <div class="exp-card-top">
                <span class="exp-id mono">{e.experiment_key}</span>
                <span
                  class={`semantic-pill semantic-pill--${e.status === 'RUNNING' ? 'cobalt' : e.status === 'DRAFT' ? 'neutral' : 'emerald'} mono`}
                >
                  {e.status === 'RUNNING' ? `RUNNING · ${String(e.traffic_pct)}% TRAFFIC` : e.status}
                </span>
              </div>
              <div>
                <h3 class="exp-title">{e.slot_key}</h3>
                <div class="exp-slot mono">variants: {e.variants.join(' · ')}</div>
              </div>
              <div class="exp-bars mono">
                <div class="exp-bar-row">
                  <span>Traffic</span>
                  <div class="exp-bar-track">
                    <Bar class="exp-bar-fill--var" pct={e.traffic_pct} />
                  </div>
                  <span>{e.traffic_pct.toFixed(1)}%</span>
                </div>
              </div>
              <div class="exp-stats-row mono">
                <span class="exp-stat-chip">created {e.created_at.slice(0, 10)}</span>
                {e.started_at === null ? null : (
                  <span class="exp-stat-chip">started {e.started_at.slice(0, 10)}</span>
                )}
                {e.stopped_at === null ? null : (
                  <span class="exp-stat-chip">stopped {e.stopped_at.slice(0, 10)}</span>
                )}
                <span class="exp-stat-chip">{e.variants.length} variants</span>
              </div>
              <div class="exp-guardrails mono">
                <span>SAFE-SLOT PREFIX: {slotPrefixOf(e.slot_key)} ✓</span>
                <span>Lift / p-value / SRM: not measured yet</span>
              </div>
              <div class="exp-card-footer">
                <span class="mono muted-xs">Audited &middot; admin_audit_log</span>
                {e.status === 'STOPPED' ? (
                  <span class="exp-audit-stamp mono">Stopped &middot; final</span>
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
        <span>STATUS: {experiment.status}</span>
        <span>TRAFFIC: {experiment.traffic_pct}%</span>
      </div>
      <div class="locked-surfaces-box">
        <div class="locked-box-head mono">
          <span>&#10003; POSTGRES CHECK: chk_experiment_safe_slot_prefix</span>
          <span>SAFE PREFIXES ONLY &middot; PROTECTED CONCERNS REFUSED</span>
        </div>
        <ul class="locked-surfaces-list">
          {EXPERIMENT_SAFE_SLOT_PREFIXES.map((p) => (
            <li key={p}>Safe prefix: {p}.*</li>
          ))}
          <li>Never: {EXPERIMENT_PROTECTED_FRAGMENTS.join(', ')}</li>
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
          class="filter-select"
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
        <ProblemNote error={mutation.error} />
      ) : null}
    </AuditModal>
  );
}
