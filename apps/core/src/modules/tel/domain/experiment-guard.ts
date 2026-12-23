/**
 * When a RUNNING experiment is stopped without a human (ENG-T8 ADR-S-T8-13), as a pure function of measured counts. A halt is always safe: every subject gets the control. So the rules prefer a false
 * halt to a missed one: 2 points at 50 subjects a side is inside the noise, and is a halt all the same.
 */
export interface VariantHealth {
  readonly variant: string;
  /** Every assigned subject. */
  readonly subjects: number;
  /** Those assigned more than 30 minutes ago: only they can be judged abandoned. */
  readonly matured: number;
  readonly abandoned: number;
}

export type HaltReason = 'SRM' | 'ABANDONMENT' | 'BREAKER';

export interface HaltDecision {
  readonly reason: HaltReason;
  /** The measured facts of the decision: counts and thresholds, never a subject. */
  readonly stats: Readonly<Record<string, number | string | readonly string[]>>;
}

export const EXPERIMENT_GUARD = {
  srmMinSubjects: 200,
  /** Chi-square critical values at p < 0.001 for 1, 2 and 3 degrees of freedom (2, 3 and 4 variants). */
  srmCritical: [10.828, 13.816, 16.266],
  abandonmentMinSubjects: 50,
  abandonmentPoints: 2,
  haltingBreakers: ['CB-01', 'CB-02', 'CB-06'],
} as const;

/** The control of an experiment: the variant called `control`, else the first one. */
export const controlOf = (variants: readonly VariantHealth[]): VariantHealth | undefined =>
  variants.find((v) => v.variant === 'control') ?? variants[0];

/** Pearson's statistic against an even split of `counts`. */
export function chiSquareEven(counts: readonly number[]): number {
  const expected = counts.reduce((a, n) => a + n, 0) / counts.length;
  return expected === 0 ? 0 : counts.reduce((a, n) => a + (n - expected) ** 2 / expected, 0);
}

const rounded = (n: number): number => Math.round(n * 1000) / 1000;

function sampleRatio(variants: readonly VariantHealth[]): HaltDecision | undefined {
  const total = variants.reduce((a, v) => a + v.subjects, 0);
  const critical = EXPERIMENT_GUARD.srmCritical[variants.length - 2];
  if (critical === undefined || total < EXPERIMENT_GUARD.srmMinSubjects) return undefined;
  const chiSquare = chiSquareEven(variants.map((v) => v.subjects));
  return chiSquare <= critical
    ? undefined
    : {
        reason: 'SRM',
        stats: { subjects: total, variants: variants.length, chi_square: rounded(chiSquare), critical },
      };
}

function abandonment(variants: readonly VariantHealth[]): HaltDecision | undefined {
  const control = controlOf(variants);
  if (control === undefined || control.matured < EXPERIMENT_GUARD.abandonmentMinSubjects) return undefined;
  for (const v of variants) {
    if (v === control || v.matured < EXPERIMENT_GUARD.abandonmentMinSubjects) continue;
    // integers only: (a/n - c/m) * 100 >= 2 points, without a rounding at the boundary
    const excess = 100 * (v.abandoned * control.matured - control.abandoned * v.matured);
    if (excess >= EXPERIMENT_GUARD.abandonmentPoints * v.matured * control.matured)
      return {
        reason: 'ABANDONMENT',
        stats: {
          variant: v.variant,
          matured: v.matured,
          abandoned: v.abandoned,
          control_matured: control.matured,
          control_abandoned: control.abandoned,
          excess_points: rounded(excess / (v.matured * control.matured)),
        },
      };
  }
  return undefined;
}

function breaker(redBreakers: readonly string[]): HaltDecision | undefined {
  const red = EXPERIMENT_GUARD.haltingBreakers.filter((id) => redBreakers.includes(id));
  return red.length === 0 ? undefined : { reason: 'BREAKER', stats: { breakers: red } };
}

/** The first rule that asks for a halt: the split, the abandonment, the economics breakers. */
export const evaluateExperiment = (
  variants: readonly VariantHealth[],
  redBreakers: readonly string[],
): HaltDecision | undefined => sampleRatio(variants) ?? abandonment(variants) ?? breaker(redBreakers);
