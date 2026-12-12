import { expect } from 'vitest';
import { adminSql } from '@prometheus/db/testing';

/**
 * [ruling 1] the item froze ALL four baseline columns, and they equal what the Wiki and the buyer's profile said for ITS programme at the time
 * (the IT catalogues never move a spec between the insert and this check). A NULL column would make `concat_ws` drop a field, so the field
 * count proves none is NULL.
 */
export function expectFrozenBaseline(itemId: string): void {
  const row = adminSql(
    `SELECT concat_ws('|', i.baseline_tuition_annual_eur, i.baseline_instruction_language, i.baseline_annual_budget_eur, i.baseline_spec_version)
            || '#' || concat_ws('|', s.tuition_annual_eur, p.instruction_language, ap.annual_budget_eur, s.version)
       FROM commerce.order_item i
       JOIN commerce."order" o ON o.id = i.order_id
       JOIN wiki.program_season_spec s ON s.id = i.program_season_spec_id
       JOIN wiki.program p ON p.id = i.program_id
       LEFT JOIN intake.academic_profile ap ON ap.applicant_id = o.applicant_id
      WHERE i.id = '${itemId}'`,
  );
  const [frozen = '', live = ''] = row.split('#');
  expect(frozen.split('|'), `the baseline of item ${itemId}`).toHaveLength(4);
  expect(frozen).toBe(live);
}
