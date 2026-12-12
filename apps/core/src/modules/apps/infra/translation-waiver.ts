import type { DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';
import { PRIOR_DEGREE_DIPLOMA_CODES, TRANSLATION_OF_PRIOR_DEGREE_CODES } from '../../requirements/index.js';
import {
  languageCodeOf,
  listedWaiverLanguagesOf,
  PRE_SUBMISSION_STATUSES,
  translationWaiverApplies,
  TRANSLATION_WAIVER_REASON,
} from '../domain/translation-waiver.js';

type Trx = Transaction<DB>;

/**
 * Waives the prior-degree translation items of `applicationIds` whose programme lists the applicant's language and whose applicant has a
 * VALIDATED diploma that says the same (HUMAN-4). The caller holds the applications' L4 locks and runs the readiness recompute after. The
 * pure rule decides; the UPDATE only applies it, and never touches an item that is already VALIDATED or WAIVED, nor an application past
 * submission (carry C-3 / architect M-A4 C2 L-6: the same status filter as the revert). Returns the applications that had an item waived or
 * reverted.
 */
export async function applyTranslationWaiverIn(
  trx: Trx,
  applicationIds: readonly string[],
): Promise<string[]> {
  const changed: string[] = [];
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
    // the vault says what its validated prior-degree diplomas say (`vault.prior_degree_facts_v`, carry C-2): apps never reads a report itself
    const diplomas = await trx
      .selectFrom('vault.prior_degree_facts_v')
      .select('instruction_language as language')
      .where('applicant_id', '=', app.applicant_id)
      .where('document_type', 'in', [...PRIOR_DEGREE_DIPLOMA_CODES])
      .execute();
    const applies =
      listedLanguages.length > 0 &&
      translationWaiverApplies({
        listedLanguages,
        profileLanguage: languageCodeOf(app.profile_language),
        diplomaLanguages: diplomas.map((d) => languageCodeOf(d.language)),
      });
    if (!applies) {
      if (await revertSystemWaiverIn(trx, applicationId)) changed.push(applicationId);
      continue;
    }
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
      .where('application_id', 'in', (qb) =>
        qb
          .selectFrom('apps.application')
          .select('id')
          .where('status', 'in', [...PRE_SUBMISSION_STATUSES])
          .where('swap_locked_at', 'is', null),
      )
      .returning('id')
      .execute();
    if (moved.length > 0) changed.push(applicationId);
  }
  return changed;
}

/**
 * Reverts the translation waivers the system made when their basis is gone: back to MISSING, or NEEDS_REVISION when a document is linked.
 * A waiver with an admin (`waived_by_admin_id`) or another reason is a human's call and is never touched.
 */
async function revertSystemWaiverIn(trx: Trx, applicationId: string): Promise<boolean> {
  const reverted = await trx
    .updateTable('apps.checklist_item')
    .set({
      status: sql`CASE WHEN linked_document_id IS NULL THEN 'MISSING' ELSE 'NEEDS_REVISION' END`,
      waiver_reason: null,
      waived_at: null,
      waived_by_admin_id: null,
      updated_at: sql`now()`,
    })
    .where('application_id', '=', applicationId)
    .where('requirement_code', 'in', [...TRANSLATION_OF_PRIOR_DEGREE_CODES])
    .where('status', '=', 'WAIVED')
    .where('waived_by_admin_id', 'is', null)
    .where('waiver_reason', '=', TRANSLATION_WAIVER_REASON)
    .where('application_id', 'in', (qb) =>
      qb
        .selectFrom('apps.application')
        .select('id')
        .where('status', 'in', [...PRE_SUBMISSION_STATUSES])
        .where('swap_locked_at', 'is', null),
    )
    .returning('id')
    .execute();
  return reverted.length > 0;
}
