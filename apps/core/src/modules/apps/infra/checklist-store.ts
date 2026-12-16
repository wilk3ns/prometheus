import { uploadTarget, type UploadTarget } from '../domain/corrections.js';
import { applyTranslationWaiverIn } from './translation-waiver.js';
import { isLinkable, LINKABLE_STATUSES } from '../domain/linkability.js';
import type { DB, Database } from '@prometheus/db';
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
 * Lock order of EVERY writer here: L4 applications ascending by id (ALL of the applicant's, in one statement: see `linkDocumentIn`) -> the
 * slot group -> its checklist items ascending by id. WF-02 takes the same order (its application first, then the slot groups in
 * `requirement_code` order), so a WF-04 on one applicant's document and a sibling WF-02 of the same applicant can never wait on each
 * other in a cycle.
 */

/** Mandatory items of an application that are neither VALIDATED nor WAIVED. The ONE definition of "still open". */
export async function countOpenMandatoryIn(trx: Trx, applicationId: string): Promise<number> {
  const open = await trx
    .selectFrom('apps.checklist_item')
    .select(({ fn }) => fn.countAll<string>().as('n'))
    .where('application_id', '=', applicationId)
    .where('is_mandatory', '=', true)
    // only what is due at submission gates; post-admission and on-arrival items stay on the list (TC-15 H-3)
    .where('phase', '=', 'SUBMISSION')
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
  /**
   * Documents of the same slot group that are VALIDATED, still held and NEWER than `document` (TC-17 M-2). A re-driven older document
   * (WF-21 effects re-drive) must never displace the link of one of these: "the latest valid document wins" holds by upload order,
   * not by the order the effects happen to run in.
   */
  readonly newerDocumentIds: ReadonlySet<string>;
  readonly asOf: Date;
}

export interface LinkOutcome {
  /** Items now VALIDATED with this document. */
  readonly validated: number;
  /** Items the document does NOT satisfy (a stricter sibling limit): NEEDS_REVISION. */
  readonly needsRevision: number;
  /** Applications that moved COLLECTING_DOCS -> READY_TO_SUBMIT by this link (one that regressed is demoted silently). */
  readonly ready: readonly string[];
}

/**
 * Moves one locked application between COLLECTING_DOCS and READY_TO_SUBMIT to match its checklist: all mandatory items validated
 * promotes it, a regressed item (an open mandatory item) demotes it. Anything else (SUBMITTED, closed) is never touched.
 */
export async function syncReadinessIn(
  trx: Trx,
  applicationId: string,
): Promise<'READY' | 'REGRESSED' | undefined> {
  const open = await countOpenMandatoryIn(trx, applicationId);
  if (open === 0) {
    const moved = await trx
      .updateTable('apps.application')
      .set({ status: 'READY_TO_SUBMIT', updated_at: sql`now()` })
      .where('id', '=', applicationId)
      .where('status', '=', 'COLLECTING_DOCS')
      .returning('id')
      .executeTakeFirst();
    return moved === undefined ? undefined : 'READY';
  }
  const back = await trx
    .updateTable('apps.application')
    .set({ status: 'COLLECTING_DOCS', updated_at: sql`now()` })
    .where('id', '=', applicationId)
    .where('status', '=', 'READY_TO_SUBMIT')
    .where('swap_locked_at', 'is', null)
    .returning('id')
    .executeTakeFirst();
  return back === undefined ? undefined : 'REGRESSED';
}

/**
 * A document leaves its slot for good (the Art. 9 consent withdrawal): every checklist item it satisfied, on ANY application, is OPEN again (MISSING, link dropped, no penalty) and the readiness of
 * those applications is recomputed (READY_TO_SUBMIT regresses to COLLECTING_DOCS). A WAIVED item keeps its waiver; a SUBMITTED, handed-over or swap-locked application keeps its status (a pack-locked
 * one cannot take a re-upload: ops waives the item). The CALLER holds the applicant's applications (L4, ascending) locked: the same order as `linkDocumentIn`.
 * Returns `changed` (readiness moved) and `frozen` (applications whose status cannot change although a non-waived item was reopened: a human must be told).
 */
export async function reopenItemsOfDocumentIn(
  trx: Trx,
  documentId: string,
): Promise<{ readonly changed: readonly string[]; readonly frozen: readonly string[] }> {
  // every application, whatever its status: the item stops pointing at an erased file (architect ruling M-4); `syncReadinessIn` leaves a SUBMITTED or pack-locked application's status alone
  const reopened = await trx
    .updateTable('apps.checklist_item')
    .set({
      status: sql`CASE WHEN status = 'WAIVED' THEN 'WAIVED' ELSE 'MISSING' END`,
      linked_document_id: null,
      updated_at: sql`now()`,
    })
    .where('linked_document_id', '=', documentId)
    .returning(['application_id', 'status'])
    .execute();
  const applicationIds = [...new Set(reopened.map((r) => r.application_id))].sort();
  const changed: string[] = [];
  const frozen: string[] = [];
  for (const applicationId of applicationIds) {
    if ((await syncReadinessIn(trx, applicationId)) !== undefined) changed.push(applicationId);
    const app = await trx
      .selectFrom('apps.application')
      .select(['status', 'swap_locked_at'])
      .where('id', '=', applicationId)
      .executeTakeFirst();
    if (app !== undefined && (app.swap_locked_at !== null || !LINKABLE_STATUSES.includes(app.status)))
      if (reopened.some((r) => r.application_id === applicationId && r.status !== 'WAIVED'))
        frozen.push(applicationId);
  }
  return { changed, frozen };
}

/**
 * Where an upload to a slot group may go (TC-18 6.4 as amended by FO-T6-2): the bound applications and the OPEN correction requests on the
 * group's items are read together, and the pure `uploadTarget` decides.
 */
export async function uploadTargetIn(q: Trx | Database, slotGroupId: string): Promise<UploadTarget> {
  const items = q
    .selectFrom('apps.checklist_item')
    .select('application_id')
    .where('slot_group_id', '=', slotGroupId);
  const bound = await q
    .selectFrom('apps.application as a')
    .select(['a.status', 'a.swap_locked_at'])
    .where('a.id', 'in', items)
    .execute();
  if (bound.some(isLinkable)) return { kind: 'LINKABLE' };
  const open = await q
    .selectFrom('apps.document_correction_request as r')
    .innerJoin('apps.checklist_item as ci', 'ci.id', 'r.checklist_item_id')
    .innerJoin('apps.application as a', 'a.id', 'ci.application_id')
    .select(['r.id', 'a.status as applicationStatus'])
    .where('ci.slot_group_id', '=', slotGroupId)
    .where('r.status', '=', 'OPEN')
    .where('r.expires_at', '>', sql<Date>`now()`) // an expired request answers no upload, whether or not anything has written EXPIRED yet
    .execute();
  return uploadTarget(bound, open);
}

/** The frozen-slot gate of the upload routes: a slot group is frozen unless a document may still change an application or answer an open correction. */
export async function isSlotGroupFrozenIn(q: Trx | Database, slotGroupId: string): Promise<boolean> {
  return (await uploadTargetIn(q, slotGroupId)).kind === 'FROZEN';
}

/** Applications that own a checklist item of the slot group (read AFTER the applicant's applications are locked: no WF-02 can still be merging). */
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
  // EVERY application of the applicant is locked in ONE ascending statement, before anything else. The set of applications of a slot group is
  // NOT a safe thing to lock by: a sibling WF-02 that has not merged its checklist yet makes the set GROW between a read and the locks, and
  // locking the late (lower-id) application while already holding a higher one is an L4 order inversion (a deadlock with any transaction that
  // holds the lower one and waits for the higher). The applicant's own applications cannot grow into a lower id (ids are time-ordered), and no WF-02
  // of them can be in flight once they are held, so the slot group's set is read afterwards, under the locks, and is final.
  // only the applications a document may still change are linked: a SUBMITTED / handed-over / swap-locked one is frozen (TC-14 MEDIUM-1)
  const held = await trx
    .selectFrom('apps.application')
    .select(['id', 'status', 'swap_locked_at'])
    .where('applicant_id', '=', req.applicantId)
    .orderBy('id')
    .forUpdate()
    .execute();
  const inSlot = new Set(await applicationsOfSlotIn(trx, req.slotGroupId));
  const locked = held.filter((r) => inSlot.has(r.id) && isLinkable(r)).map((r) => r.id);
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
    .select(['id', 'application_id', 'status', 'linked_document_id'])
    .where('slot_group_id', '=', req.slotGroupId)
    .where('status', '<>', 'WAIVED')
    .orderBy('id')
    .forUpdate()
    .execute();
  let validated = 0;
  let needsRevision = 0;
  for (const item of items) {
    if (!locked.includes(item.application_id)) continue;
    // a document that does NOT fit never displaces a VALIDATED one (a late stricter upload cannot demote a good item); one that fits
    // replaces it (the latest valid document wins)
    if (!fits && item.status === 'VALIDATED' && item.linked_document_id !== req.document.id) continue;
    if (
      item.status === 'VALIDATED' &&
      item.linked_document_id !== null &&
      req.newerDocumentIds.has(item.linked_document_id)
    )
      continue;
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
  // a diploma that just passed may complete the PoliMi translation waiver (HUMAN-4); the readiness recompute below sees it
  await applyTranslationWaiverIn(trx, locked);
  const ready: string[] = [];
  for (const applicationId of locked) {
    if ((await syncReadinessIn(trx, applicationId)) === 'READY') ready.push(applicationId);
  }
  return { validated, needsRevision, ready };
}
