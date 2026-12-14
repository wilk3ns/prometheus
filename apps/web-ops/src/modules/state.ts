import { signal } from '@preact/signals';
import type { StreamFilter } from '../data';

/**
 * The cockpit's ephemeral UI state (ADR-S-T7-04: Signals, memory only), the port of the mockup's `state` object: it survives a jump between
 * M7 and M8 as the mockup's did, and dies with the page. No server data is kept here (that is TanStack Query's).
 */
export const OBS_WINDOWS = [7, 14, 30] as const;
export type ObsWindow = (typeof OBS_WINDOWS)[number];

export const m8Window = signal<ObsWindow>(14);
export const m8Compare = signal(false);
/** Zone 1 -> Zone 2 bridge: the inclusive waterfall step span (1-based ordinals) highlighted. */
export const m8Highlight = signal<readonly [number, number] | null>(null);

/** M8 -> M7 bridge: the Looking Glass narrowed to one feedback subject, with the words of where it came from. */
export const m7Cohort = signal<{ readonly subject: string; readonly label: string } | null>(null);
/** The heatmap cell filter: one subject x surface. */
export const m7Cell = signal<{
  readonly subject: string;
  readonly surface: string;
  readonly label: string;
} | null>(null);
export const m7StreamFilter = signal<StreamFilter>('all');

/**
 * Which feedback subject (docs/11 `subject_type`) speaks for a waterfall step, and back. A step no subject speaks for (landing, account,
 * portal submission) has no Looking Glass cohort. [ASSUMPTION: studio mapping of the docs/12 steps to the docs/11 subjects; product to confirm.]
 */
export const SUBJECT_OF_STEP: Readonly<Record<number, string | undefined>> = {
  3: 'VOICE_INTAKE',
  4: 'VOICE_INTAKE',
  5: 'MATCH_RESULT',
  6: 'CHECKOUT',
  7: 'PARENT_PAY',
  8: 'DOC_VERDICT',
};

export const STEP_OF_SUBJECT: Readonly<Record<string, number | undefined>> = {
  VOICE_INTAKE: 4,
  BLUEPRINT: 5,
  MATCH_RESULT: 5,
  CHECKOUT: 6,
  PARENT_PAY: 7,
  DOC_VERDICT: 8,
};

export function resetCockpitState(): void {
  m8Window.value = 14;
  m8Compare.value = false;
  m8Highlight.value = null;
  m7Cohort.value = null;
  m7Cell.value = null;
  m7StreamFilter.value = 'all';
}
