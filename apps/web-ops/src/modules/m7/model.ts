import type { FeedbackCell } from '../../data';

/**
 * The pure side of the Looking Glass view (docs/08 Module 7, docs/11), the port of the mockup's heatmap and health strip on the ops-api's
 * feedback aggregates (`GET /looking-glass/overview`: day x subject x surface, up/down/neutral). A suppressed cell (k<5) has no measures and
 * feeds no figure; a figure that skipped one says so.
 */

/** docs/11 `subject_type`, in the order of the product journey (the heatmap's rows). */
export const SUBJECT_ORDER = [
  'VOICE_INTAKE',
  'MATCH_RESULT',
  'BLUEPRINT',
  'CHECKOUT',
  'PARENT_PAY',
  'DOC_VERDICT',
  'ESSAY_REVIEW',
  'COUNSELOR_REPLY',
] as const;

export const SUBJECT_LABEL: Readonly<Record<string, string>> = {
  VOICE_INTAKE: 'Voice / Chat Intake',
  MATCH_RESULT: 'Match Results',
  BLUEPRINT: 'Blueprint & Citations',
  CHECKOUT: 'Checkout',
  PARENT_PAY: 'Parent Pay',
  DOC_VERDICT: 'VLM Document Vault',
  ESSAY_REVIEW: 'Essay Review',
  COUNSELOR_REPLY: 'AI Counselor',
};

export const subjectLabel = (s: string): string => SUBJECT_LABEL[s] ?? s;

export interface Totals {
  readonly respondents: number;
  readonly up: number;
  readonly down: number;
  readonly neutral: number;
  readonly suppressedCells: number;
  readonly cells: number;
}

export function totals(cells: readonly FeedbackCell[]): Totals {
  let respondents = 0;
  let up = 0;
  let down = 0;
  let neutral = 0;
  let suppressedCells = 0;
  for (const c of cells) {
    if (c.suppressed || c.respondents === null) {
      suppressedCells += 1;
      continue;
    }
    respondents += c.respondents;
    up += c.up_count ?? 0;
    down += c.down_count ?? 0;
    neutral += c.neutral_count ?? 0;
  }
  return { respondents, up, down, neutral, suppressedCells, cells: cells.length };
}

/** `part` of all sentiments, one decimal; `null` with none. */
export function sharePct(part: number, t: Totals): number | null {
  const all = t.up + t.down + t.neutral;
  return all === 0 ? null : Math.round((part * 1000) / all) / 10;
}

export interface HeatCell {
  readonly subject: string;
  readonly surface: string;
  /** Negative answers over all answers in the exposed cells, one decimal; `null` when every contributing cell was k<5 (or none answered). */
  readonly negativePct: number | null;
  readonly respondents: number;
  readonly suppressed: number;
}

export interface Heatmap {
  readonly subjects: readonly string[];
  readonly surfaces: readonly string[];
  readonly cell: (subject: string, surface: string) => HeatCell | undefined;
}

/** Rows: the subjects present (journey order); columns: the surfaces present (by answers, most first). */
export function heatmap(cells: readonly FeedbackCell[]): Heatmap {
  const acc = new Map<string, { down: number; all: number; respondents: number; suppressed: number }>();
  const surfaceWeight = new Map<string, number>();
  const subjects = new Set<string>();
  for (const c of cells) {
    subjects.add(c.subject_type);
    const key = `${c.subject_type}\u0000${c.surface_code}`;
    const a = acc.get(key) ?? { down: 0, all: 0, respondents: 0, suppressed: 0 };
    if (c.suppressed || c.respondents === null) a.suppressed += 1;
    else {
      a.down += c.down_count ?? 0;
      a.all += (c.up_count ?? 0) + (c.down_count ?? 0) + (c.neutral_count ?? 0);
      a.respondents += c.respondents;
    }
    acc.set(key, a);
    surfaceWeight.set(c.surface_code, (surfaceWeight.get(c.surface_code) ?? 0) + (c.respondents ?? 0));
  }
  const order = (s: string): number => {
    const i = (SUBJECT_ORDER as readonly string[]).indexOf(s);
    return i === -1 ? SUBJECT_ORDER.length : i;
  };
  return {
    subjects: [...subjects].sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1)),
    surfaces: [...surfaceWeight.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([s]) => s),
    cell: (subject, surface) => {
      const a = acc.get(`${subject}\u0000${surface}`);
      if (a === undefined) return undefined;
      return {
        subject,
        surface,
        negativePct: a.all === 0 ? null : Math.round((a.down * 1000) / a.all) / 10,
        respondents: a.respondents,
        suppressed: a.suppressed,
      };
    },
  };
}

/** The mockup's heatmap tones: < 2% low, 2-5.9% amber, >= 6% crimson. */
export const heatTone = (pct: number): '' | ' hm-cell-btn--amber' | ' hm-cell-btn--crimson' =>
  pct >= 6 ? ' hm-cell-btn--crimson' : pct >= 2 ? ' hm-cell-btn--amber' : '';

/** A signal's offset from the event, `−mm:ss` / `+mm:ss` (the mockup's Pre-Friction trail stamps). */
export function offsetStamp(signalAt: string, eventAt: string): string {
  const ms = Date.parse(signalAt) - Date.parse(eventAt);
  if (!Number.isFinite(ms)) return '—';
  const s = Math.round(Math.abs(ms) / 1000);
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${ms < 0 ? '−' : '+'}${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

/** Studio note codes for closing a feedback loop ([ASSUMPTION]: docs/11 names no closed set; the server accepts any CODE and logs it). */
export const LOOP_NOTE_CODES = [
  'FIXED_IN_PRODUCT',
  'WIKI_CORRECTED',
  'PROMPT_ADJUSTED',
  'EXPECTED_BEHAVIOUR',
  'NOT_REPRODUCIBLE',
  'DUPLICATE_FEEDBACK',
] as const;
