import type { DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';
import {
  documentSatisfies,
  DocumentConstraints,
  type DocumentConstraints as Constraints,
  type StoredDocumentFacts,
} from '../domain/constraints.js';

type Trx = Transaction<DB>;

/**
 * Checklist state transitions shared by WF-02 (`KyselyBlueprintStore.applyIn`) and WF-04 (a VALIDATED document auto-links),
 * so the two can never disagree about "ready" (TECH_CONSULT-13 M-C carry 1, 2).
 *
 * Lock order of EVERY writer here: L4 applications ascending by id -> the slot group -> its checklist items ascending by id.
 * WF-02 takes the same order (its application first, then the slot groups in `requirement_code` order), so a WF-04 on one
 * applicant's document and a sibling WF-02 of the same applicant can never wait on each other in a cycle.
 */

/** Mandatory items of an application that are neither VALIDATED nor WAIVED. The ONE definition of "still open". */
export async function countOpenMandatoryIn(trx: Trx, applicationId: string): Promise<number> {
  const open = await trx
    .selectFrom('apps.checklist_item')
    .select(({ fn }) => fn.countAll<string>().as('n'))
    .where('application_id', '=', applicationId)
    .where('is_mandatory', '=', true)
    .where('status', 'not in', ['VALIDATED', 'WAIVED'])
    .executeTakeFirstOrThrow();
  return Number(open.n);
}

export interface LinkRequest {
  readonly applicantId: string;
  readonly slotGroupId: string;
  readonly document: {
    readonly id: string;
    readonly sizeBytes: number;
    readonly mime: string;
    readonly pages: number | undefined;
    readonly expiresOn: string | undefined;
  };
  readonly asOf: Date;
}

export interface LinkOutcome {
  /** Items now VALIDATED with this document. */
  readonly validated: number;
  /** Items the document does NOT satisfy (a stricter sibling limit): NEEDS_REVISION. */
  readonly needsRevision: number;
  /** Applications that moved COLLECTING_DOCS -> READY_TO_SUBMIT by this link. */
  readonly ready: readonly string[];
}

const MAX_LOCK_ROUNDS = 3;

/** Applications that own a checklist item of the slot group (an UNLOCKED read: it seeds the L4 set). */
async function applicationsOfSlotIn(trx: Trx, slotGroupId: string): Promise<string[]> {
  const rows = await trx
    .selectFrom('apps.checklist_item')
    .select('application_id')
    .distinct()
    .where('slot_group_id', '=', slotGroupId)
    .orderBy('application_id')
    .execute();
  return rows.map((r) => r.application_id);
}

/**
 * Links a VALIDATED document to every checklist item of its slot group the document satisfies (the slot's strictest
 * constraints are the merge of every active sibling, so a document that satisfies them satisfies each), and moves every
 * `COLLECTING_DOCS` application whose mandatory items are now all validated to `READY_TO_SUBMIT`.
 */
export async function linkDocumentIn(trx: Trx, req: LinkRequest): Promise<LinkOutcome> {
  let locked: string[];
  for (let round = 0; ; round += 1) {
    const seed = await applicationsOfSlotIn(trx, req.slotGroupId);
    locked = (
      seed.length === 0
        ? []
        : await trx
            .selectFrom('apps.application')
            .select('id')
            .where('id', 'in', seed)
            .where('applicant_id', '=', req.applicantId)
            .orderBy('id')
            .forUpdate()
            .execute()
    ).map((r) => r.id);
    const again = await applicationsOfSlotIn(trx, req.slotGroupId);
    if (again.length === seed.length && again.every((id, i) => id === seed[i])) break;
    if (round + 1 >= MAX_LOCK_ROUNDS)
      throw new Error('checklist link: the slot group keeps changing under the lock');
  }
  const group = await trx
    .selectFrom('apps.slot_group')
    .select('strictest_constraints_json')
    .where('id', '=', req.slotGroupId)
    .where('applicant_id', '=', req.applicantId)
    .forUpdate()
    .executeTakeFirst();
  if (group === undefined) return { validated: 0, needsRevision: 0, ready: [] };
  const parsed = DocumentConstraints.safeParse(group.strictest_constraints_json);
  const strictest: Constraints = parsed.success ? parsed.data : {};
  const facts: StoredDocumentFacts = {
    sizeBytes: req.document.sizeBytes,
    mime: req.document.mime,
    pages: req.document.pages,
    expiresOn: req.document.expiresOn,
  };
  const fits = documentSatisfies(facts, strictest, req.asOf.getTime());
  const items = await trx
    .selectFrom('apps.checklist_item')
    .select(['id', 'application_id', 'status'])
    .where('slot_group_id', '=', req.slotGroupId)
    .where('status', '<>', 'WAIVED')
    .orderBy('id')
    .forUpdate()
    .execute();
  let validated = 0;
  let needsRevision = 0;
  for (const item of items) {
    if (!locked.includes(item.application_id)) continue;
    await trx
      .updateTable('apps.checklist_item')
      .set({
        status: fits ? 'VALIDATED' : 'NEEDS_REVISION',
        linked_document_id: req.document.id,
        updated_at: sql`now()`,
      })
      .where('id', '=', item.id)
      .execute();
    if (fits) validated += 1;
    else needsRevision += 1;
  }
  const ready: string[] = [];
  for (const applicationId of locked) {
    if ((await countOpenMandatoryIn(trx, applicationId)) !== 0) continue;
    const moved = await trx
      .updateTable('apps.application')
      .set({ status: 'READY_TO_SUBMIT', updated_at: sql`now()` })
      .where('id', '=', applicationId)
      .where('status', '=', 'COLLECTING_DOCS')
      .returning('id')
      .executeTakeFirst();
    if (moved !== undefined) ready.push(applicationId);
  }
  return { validated, needsRevision, ready };
}
