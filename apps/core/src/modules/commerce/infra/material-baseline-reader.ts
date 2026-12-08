import type { Database } from '@prometheus/db';
import type { MaterialBaseline, MaterialBaselinePort } from '../../apps/index.js';

/** The apps module's door to the baseline frozen on `commerce.order_item` (all four columns, or `null`: the item has none). */
export class KyselyMaterialBaselineReader implements MaterialBaselinePort {
  constructor(private readonly db: Database) {}

  async baselineOf(orderItemId: string): Promise<MaterialBaseline | null> {
    const r = await this.db
      .selectFrom('commerce.order_item')
      .select([
        'baseline_tuition_annual_eur',
        'baseline_instruction_language',
        'baseline_annual_budget_eur',
        'baseline_spec_version',
      ])
      .where('id', '=', orderItemId)
      .executeTakeFirst();
    if (
      r === undefined ||
      r.baseline_tuition_annual_eur === null ||
      r.baseline_instruction_language === null ||
      r.baseline_annual_budget_eur === null ||
      r.baseline_spec_version === null
    )
      return null;
    return {
      tuitionAnnualEur: r.baseline_tuition_annual_eur,
      instructionLanguage: r.baseline_instruction_language,
      annualBudgetEur: r.baseline_annual_budget_eur,
      specVersion: r.baseline_spec_version,
    };
  }
}
