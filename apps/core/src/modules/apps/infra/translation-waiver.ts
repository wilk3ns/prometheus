import type { DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';
import {
  languageCodeOf,
  listedWaiverLanguagesOf,
  translationWaiverApplies,
  TRANSLATION_OF_PRIOR_DEGREE_CODES,
  TRANSLATION_WAIVER_REASON,
} from '../domain/translation-waiver.js';

type Trx = Transaction<DB>;

/**
 * Waives the prior-degree translation items of `applicationIds` whose programme lists the applicant's language and whose applicant has a
 * VALIDATED diploma that says the same (HUMAN-4). The caller holds the applications' L4 locks and runs the readiness recompute after. The
 * pure rule decides; the UPDATE only applies it, and never touches an item that is already VALIDATED or WAIVED. Returns the applications
 * that had an item waived.
 */
export async function applyTranslationWaiverIn(
  trx: Trx,
  applicationIds: readonly string[],
): Promise<string[]> {
  const waived: string[] = [];
  for (const applicationId of [...applicationIds].sort()) {
    const app = await trx
      .selectFrom('apps.application as a')
      .leftJoin('apps.compiled_blueprint as b', 'b.id', 'a.compiled_blueprint_id')
      .select([
        'a.applicant_id',
        sql<unknown>`a.matched_profile_snapshot_json -> 'prior_instruction_language'`.as('profile_language'),
        sql<unknown>`b.payload_json -> 'layers' -> 'program' -> 'translation_waiver_languages'`.as('listed'),
      ])
      .where('a.id', '=', applicationId)
      .executeTakeFirst();
    if (app === undefined) continue;
    const listedLanguages = listedWaiverLanguagesOf(app.listed);
    if (listedLanguages.length === 0) continue;
    const diplomas = await trx
      .selectFrom('vault.document')
      .select(sql<unknown>`report_json -> 'instruction_language'`.as('language'))
      .where('applicant_id', '=', app.applicant_id)
      .where('validation_status', '=', 'VALIDATED')
      .where(sql<boolean>`report_json ->> 'doc_class' = 'DIPLOMA'`)
      .execute();
    if (
      !translationWaiverApplies({
        listedLanguages,
        profileLanguage: languageCodeOf(app.profile_language),
        diplomaLanguages: diplomas.map((d) => languageCodeOf(d.language)),
      })
    )
      continue;
    const moved = await trx
      .updateTable('apps.checklist_item')
      .set({
        status: 'WAIVED',
        waiver_reason: TRANSLATION_WAIVER_REASON,
        waived_at: sql`now()`,
        updated_at: sql`now()`,
      })
      .where('application_id', '=', applicationId)
      .where('requirement_code', 'in', [...TRANSLATION_OF_PRIOR_DEGREE_CODES])
      .where('status', 'not in', ['VALIDATED', 'WAIVED'])
      .returning('id')
      .execute();
    if (moved.length > 0) waived.push(applicationId);
  }
  return waived;
}
