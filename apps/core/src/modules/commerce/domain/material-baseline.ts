/** What a catalogue entry says about the programme at pricing time (the Wiki facts the baseline freezes). */
export interface BaselineFacts {
  readonly tuitionAnnualEur: number | null;
  readonly instructionLanguage: string | null;
  readonly specVersion: number | null;
}

/** The four `commerce.order_item.baseline_*` columns, set together (`chk_order_item_baseline_all_or_none`). */
export interface BaselineColumns {
  readonly baseline_tuition_annual_eur: number;
  readonly baseline_instruction_language: string;
  readonly baseline_annual_budget_eur: number;
  readonly baseline_spec_version: number;
}

/**
 * The baseline a new order item freezes (architect ruling 1): ALL four columns or none. A missing Wiki fact or a buyer who stated no budget
 * leaves the item without a baseline, which WF-02 later reports (P2) instead of guessing an outcome.
 */
export function baselineOf(
  facts: BaselineFacts,
  annualBudgetEur: number | null,
): BaselineColumns | undefined {
  if (
    facts.tuitionAnnualEur === null ||
    facts.instructionLanguage === null ||
    facts.specVersion === null ||
    annualBudgetEur === null
  )
    return undefined;
  return {
    baseline_tuition_annual_eur: facts.tuitionAnnualEur,
    baseline_instruction_language: facts.instructionLanguage,
    baseline_annual_budget_eur: annualBudgetEur,
    baseline_spec_version: facts.specVersion,
  };
}
