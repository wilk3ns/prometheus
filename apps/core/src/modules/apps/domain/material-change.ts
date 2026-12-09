/**
 * What the paid order item froze about the programme at checkout (migration 0017: `commerce.order_item.baseline_*`). All four facts or none:
 * an item that predates the baseline, or a buyer who stated no budget, has no baseline.
 */
export interface MaterialBaseline {
  /** The Wiki's non-EU / CIS annual tuition at checkout (int EUR per year). */
  readonly tuitionAnnualEur: number;
  /** ISO 639-1 language of instruction at checkout. */
  readonly instructionLanguage: string;
  /** The buyer's stated maximum annual tuition budget (HUMAN-2): the item's own figure, never read from the live profile. */
  readonly annualBudgetEur: number;
  /** The `program_season_spec.version` the baseline was taken at. */
  readonly specVersion: number;
}

export type MaterialReason = 'INSTRUCTION_LANGUAGE_CHANGED' | 'MATERIAL_TUITION_INCREASE';

/**
 * What the verified Wiki says now against what the buyer was shown at checkout (HUMAN-2 / FO-T6-4):
 *  - `MATERIAL`: the application is diverted to Scenario A (a refund REQUEST, never an automatic refund);
 *  - `MINOR`: a tuition difference that is not material: the applicant is told, nothing else changes;
 *  - `BASELINE_MISSING` / `FACTS_MISSING`: no automatic outcome; ops is told once (P2) and the eligible path continues.
 */
export type MaterialChange =
  | { readonly kind: 'NONE' }
  | { readonly kind: 'MINOR'; readonly fromTuitionEur: number; readonly toTuitionEur: number }
  | { readonly kind: 'MATERIAL'; readonly reasons: readonly MaterialReason[] }
  | { readonly kind: 'BASELINE_MISSING' }
  | { readonly kind: 'FACTS_MISSING' };

/** A rise is material above 15 % AND above EUR 500 a year, or when it takes the tuition over the buyer's own budget. */
const MATERIAL_RISE_PERCENT = 15;
const MATERIAL_RISE_EUR = 500;

export function materialChangeOf(
  baseline: MaterialBaseline | null,
  verified: { readonly instructionLanguage: string; readonly tuitionAnnualEur: number | null },
): MaterialChange {
  if (baseline === null) return { kind: 'BASELINE_MISSING' };
  const reasons: MaterialReason[] = [];
  // a changed language is material on its own: an unreadable tuition must not hide it (architect M-A3b C2 L-1)
  if (verified.instructionLanguage !== baseline.instructionLanguage)
    reasons.push('INSTRUCTION_LANGUAGE_CHANGED');
  if (verified.tuitionAnnualEur === null)
    return reasons.length > 0 ? { kind: 'MATERIAL', reasons } : { kind: 'FACTS_MISSING' };
  const now = verified.tuitionAnnualEur;
  const was = baseline.tuitionAnnualEur;
  const rise = now - was;
  const overBudget = now > baseline.annualBudgetEur && now > was;
  const steep = rise * 100 > MATERIAL_RISE_PERCENT * was && rise > MATERIAL_RISE_EUR;
  if (overBudget || steep) reasons.push('MATERIAL_TUITION_INCREASE');
  if (reasons.length > 0) return { kind: 'MATERIAL', reasons };
  return rise === 0 ? { kind: 'NONE' } : { kind: 'MINOR', fromTuitionEur: was, toTuitionEur: now };
}
