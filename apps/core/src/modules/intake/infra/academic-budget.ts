import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';

/**
 * The applicant's own stated maximum annual tuition (HUMAN-2: `intake.academic_profile.annual_budget_eur`). `null`: no profile row.
 * Intake owns the table; other modules read the figure through this helper, inside their own transaction (architect M-A3b C2 L-3).
 */
export async function annualBudgetOfIn(trx: Transaction<DB>, applicantId: string): Promise<number | null> {
  const row = await trx
    .selectFrom('intake.academic_profile')
    .select('annual_budget_eur')
    .where('applicant_id', '=', applicantId)
    .executeTakeFirst();
  return row?.annual_budget_eur ?? null;
}
