import type { WaterfallCell } from '../../data';

/**
 * The pure side of the Observatory view (docs/08 Module 8; the port of the mockup's `computeFilteredM8`, which invented its figures). Every
 * number here is derived from the ops-api's daily waterfall cells and nothing else:
 *
 *  - a window figure is a SUM of daily distinct actors (the server's own convention for the conversion killers, `domain/observatory.ts`
 *    topKillers): "actor-days", stated as Σ daily in the UI, never sold as unique people;
 *  - a ratio between two steps counts only days on which BOTH cells are exposed (a k<5 cell carries no number and feeds no figure), and
 *    says `partial` when it skipped one;
 *  - no money is computed anywhere (ADR-S-T7-04).
 */

/** The nine steps of docs/12 Zone 2, in order: the names the server counts by (`@prometheus/contracts` FUNNEL_STEPS) and their labels. */
export const WATERFALL_STEPS = [
  { ordinal: 1, eventName: 'landing_engaged_10s', label: 'Landed >10s (engaged)' },
  { ordinal: 2, eventName: 'account_registered', label: 'Account registered' },
  { ordinal: 3, eventName: 'intake_started', label: 'Voice / Chat intake started' },
  { ordinal: 4, eventName: 'intake_completed', label: 'Intake completed' },
  { ordinal: 5, eventName: 'match_shortlisted', label: 'Match shortlisted' },
  { ordinal: 6, eventName: 'checkout_started', label: 'Checkout started' },
  { ordinal: 7, eventName: 'order_paid', label: 'Order paid' },
  { ordinal: 8, eventName: 'stage6_pack_ready', label: 'Stage 6 pack ready' },
  { ordinal: 9, eventName: 'portal_submitted', label: 'Official portal submitted' },
] as const;

export const stepLabel = (ordinal: number): string =>
  WATERFALL_STEPS.find((s) => s.ordinal === ordinal)?.label ?? `Step ${String(ordinal)}`;

export const stepNum = (ordinal: number): string => String(ordinal).padStart(2, '0');

/** `YYYY-MM-DD` of `now` minus `days` (UTC calendar days). */
export function dayMinus(now: Date, days: number): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * Splits a 2N-day answer into the current N days and the N before them. The current window holds the days AFTER `today - N`, so with the
 * server's day partitions a 14-day window is today and the 13 days before it.
 */
export function splitWindow(
  cells: readonly WaterfallCell[],
  windowDays: number,
  now: Date,
): { readonly current: readonly WaterfallCell[]; readonly prior: readonly WaterfallCell[] } {
  const cut = dayMinus(now, windowDays);
  return { current: cells.filter((c) => c.day > cut), prior: cells.filter((c) => c.day <= cut) };
}

export interface StepSummary {
  readonly ordinal: number;
  readonly label: string;
  /** Σ daily distinct actors over the exposed days. */
  readonly actors: number;
  /** Days whose cell was suppressed (k<5): they add nothing to `actors`. */
  readonly suppressedDays: number;
  readonly exposedDays: number;
  /** `actors` as a percent of step 1's, one decimal; `null` while step 1 has none. */
  readonly pctOfFirst: number | null;
  /** Percent of the previous step's actors lost at this step, one decimal; `null` for step 1 or with no previous actors. */
  readonly dropFromPrevPct: number | null;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

export function summarize(cells: readonly WaterfallCell[]): readonly StepSummary[] {
  const base = WATERFALL_STEPS.map((step) => {
    let actors = 0;
    let suppressedDays = 0;
    let exposedDays = 0;
    for (const c of cells) {
      if (c.step !== step.ordinal) continue;
      if (c.suppressed || c.distinct_actors === null) suppressedDays += 1;
      else {
        actors += c.distinct_actors;
        exposedDays += 1;
      }
    }
    return { ordinal: step.ordinal, label: step.label, actors, suppressedDays, exposedDays };
  });
  const first = base[0]?.actors ?? 0;
  return base.map((s, idx) => {
    const prev = idx === 0 ? undefined : base[idx - 1];
    return {
      ...s,
      pctOfFirst: first > 0 ? round1((s.actors * 100) / first) : null,
      dropFromPrevPct:
        prev === undefined || prev.actors === 0
          ? null
          : round1(((prev.actors - s.actors) * 100) / prev.actors),
    };
  });
}

export interface Ratio {
  /** Percent, one decimal; `null` when no day had both cells exposed with a non-zero start. */
  readonly pct: number | null;
  readonly partial: boolean;
  /** The daily ratios, oldest day first (the sparkline). */
  readonly series: readonly number[];
}

/** Σ to / Σ from over the days on which both steps are exposed. */
export function stepRatio(cells: readonly WaterfallCell[], from: number, to: number): Ratio {
  const byDay = new Map<string, { from?: WaterfallCell; to?: WaterfallCell }>();
  for (const c of cells) {
    if (c.step !== from && c.step !== to) continue;
    const entry = byDay.get(c.day) ?? {};
    if (c.step === from) entry.from = c;
    else entry.to = c;
    byDay.set(c.day, entry);
  }
  let sumFrom = 0;
  let sumTo = 0;
  let partial = false;
  const series: number[] = [];
  for (const day of [...byDay.keys()].sort()) {
    const { from: a, to: b } = byDay.get(day) ?? {};
    if (a?.suppressed === true || b?.suppressed === true) {
      partial = true;
      continue;
    }
    const fa = a?.distinct_actors ?? 0;
    const tb = b?.distinct_actors ?? 0;
    sumFrom += fa;
    sumTo += tb;
    if (fa > 0) series.push(round1((tb * 100) / fa));
  }
  return { pct: sumFrom > 0 ? round1((sumTo * 100) / sumFrom) : null, partial, series };
}

/** Zone 1's five pulse figures: step-to-step conversions of the waterfall (docs/08 Module 8 Zone 1), each with its waterfall span. */
/**
 * Zone 1's five cells, in the mockup's order and with its labels (intelligence.js renderModule8 pulseItems). A cell whose figure no route
 * serves has no span: it keeps its place and says "not measured" (R5a H-3: never a substitute metric). PARENT OPEN -> PAY needs the parent's
 * pay-link open event, which is not a waterfall step; MEDIAN TIME-TO-SUBMIT needs per-applicant durations (CONTRACT_GAP C-2/C-3).
 */
export interface PulseCellDef {
  readonly label: string;
  /** The waterfall steps the ratio runs between, or `null` when the server serves no such figure. */
  readonly span: readonly [number, number] | null;
}

export const PULSE_CELLS: readonly PulseCellDef[] = [
  { label: 'ENGAGED LANDING → CALL', span: [1, 3] },
  { label: 'CALL COMPLETION', span: [3, 4] },
  { label: 'MATCH → CART', span: [5, 6] },
  { label: 'PARENT OPEN → PAY', span: null },
  { label: 'MEDIAN TIME-TO-SUBMIT', span: null },
];

/**
 * The day the server's window ends on (R5a M-5): the latest day of the answer, so the current/prior split never moves with the operator's
 * clock. `null` for an answer without cells (there is nothing to split).
 */
export function windowAnchor(cells: readonly WaterfallCell[]): Date | null {
  let latest = '';
  for (const c of cells) if (c.day > latest) latest = c.day;
  return latest === '' ? null : new Date(`${latest}T12:00:00Z`);
}

/** Change in percentage points, one decimal, signed; `null` if either side is unknown. */
export function deltaPp(current: number | null, prior: number | null): number | null {
  if (current === null || prior === null) return null;
  return round1(current - prior);
}

export const formatDelta = (pp: number): string =>
  `${pp > 0 ? '+' : pp < 0 ? '−' : '±'}${Math.abs(pp).toFixed(1)}pp`;

/** The leak pill of a step: how much of the previous step it lost. [ASSUMPTION: studio thresholds, >= 50% crimson, >= 25% amber.] */
export function leakOf(summary: StepSummary): {
  readonly tone: 'crimson' | 'amber' | 'clean';
  readonly text: string;
} {
  if (summary.ordinal === 1) return { tone: 'clean', text: 'BASE' };
  if (summary.dropFromPrevPct === null) return { tone: 'clean', text: 'NO PRIOR ACTORS' };
  const drop = summary.dropFromPrevPct;
  const tone = drop >= 50 ? 'crimson' : drop >= 25 ? 'amber' : 'clean';
  return {
    tone,
    text: `${drop > 0 ? '−' : '+'}${Math.abs(drop).toFixed(1)}% VS STEP ${stepNum(summary.ordinal - 1)}`,
  };
}

export const nf = new Intl.NumberFormat('en-US');

/** Euro cents as the server sent them, formatted (no arithmetic beyond the unit). */
export const formatEurCents = (cents: number): string =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'EUR' }).format(cents / 100);
