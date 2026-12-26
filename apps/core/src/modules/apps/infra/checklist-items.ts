import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { ChecklistDraft } from '../domain/blueprint.js';
import {
  DocumentConstraints,
  isSatisfiable,
  strictestOf,
  type DocumentConstraints as Constraints,
} from '../domain/constraints.js';

type Trx = Transaction<DB>;

export interface ChecklistItemDeps {
  readonly ids: IdGen;
  readonly log: (event: Record<string, unknown>) => void;
}

/** Applications that still count when a slot group's strictest constraints are folded (a closed application relaxes it). */
const ACTIVE_STATUSES = [
  'PAID_RESOLVING_REQ',
  'OPS_REVIEW_REQ',
  'COLLECTING_DOCS',
  'READY_TO_SUBMIT',
  'SUBMITTED',
];

function sortedKeys(c: Constraints): Array<[string, unknown]> {
  return Object.entries(c).sort(([a], [b]) => a.localeCompare(b));
}

export function parseConstraints(raw: unknown): Constraints {
  const parsed = DocumentConstraints.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

export interface SlotGroupRow {
  readonly id: string;
  readonly strictest_constraints_json: unknown;
}

/**
 * Who writes a slot group. The core writes the row itself ({@link directSlotGroups}); the ops-api login may only lock one, so its profile correction passes a writer that calls a definer
 * (`admin/minor-checklist.ts`). WHICH group is written, and with what, is decided below for both.
 */
export interface SlotGroupWrites {
  /** Creates the group or takes the row lock of the existing one; either way returns it. */
  upsertIn(
    trx: Trx,
    key: { readonly applicantId: string; readonly requirementCode: string },
  ): Promise<SlotGroupRow>;
  storeStrictestIn(
    trx: Trx,
    group: { readonly id: string; readonly applicantId: string; readonly requirementCode: string },
    strictest: Constraints,
  ): Promise<void>;
}

export const directSlotGroups = (ids: IdGen): SlotGroupWrites => ({
  // one statement: creates the group or takes the row lock of the existing one (ON CONFLICT DO UPDATE), either way returns it
  upsertIn: (trx, { applicantId, requirementCode }) =>
    trx
      .insertInto('apps.slot_group')
      .values({ id: ids.next(), applicant_id: applicantId, requirement_code: requirementCode })
      .onConflict((oc) =>
        oc.columns(['applicant_id', 'requirement_code']).doUpdateSet({ updated_at: sql`now()` }),
      )
      .returning(['id', 'strictest_constraints_json'])
      .executeTakeFirstOrThrow(),
  async storeStrictestIn(trx, { id }, strictest) {
    await trx
      .updateTable('apps.slot_group')
      .set({ strictest_constraints_json: JSON.stringify(strictest), updated_at: sql`now()` })
      .where('id', '=', id)
      .execute();
  },
});

/** Slot group + checklist item of one requirement; the group's strictest constraints fold every ACTIVE application. The caller holds the application (L4) and goes in ascending `requirement_code`. */
export async function mergeChecklistItemIn(
  trx: Trx,
  deps: ChecklistItemDeps,
  {
    applicantId,
    applicationId,
    item,
    deadline,
  }: {
    readonly applicantId: string;
    readonly applicationId: string;
    readonly item: ChecklistDraft;
    readonly deadline: Date;
  },
  slotGroups: SlotGroupWrites = directSlotGroups(deps.ids),
): Promise<void> {
  const key = { applicantId, requirementCode: item.requirement_code };
  const group = await slotGroups.upsertIn(trx, key);
  await trx
    .insertInto('apps.checklist_item')
    .values({
      id: deps.ids.next(),
      application_id: applicationId,
      slot_group_id: group.id,
      requirement_code: item.requirement_code,
      is_mandatory: item.is_mandatory,
      phase: item.phase,
      constraints_json: JSON.stringify(item.constraints),
      due_at: deadline,
    })
    .onConflict((oc) => oc.columns(['application_id', 'requirement_code']).doNothing())
    .execute();
  const all = await trx
    .selectFrom('apps.checklist_item as c')
    .innerJoin('apps.application as a', 'a.id', 'c.application_id')
    .select('c.constraints_json')
    .where('c.slot_group_id', '=', group.id)
    .where('a.status', 'in', [...ACTIVE_STATUSES])
    .execute();
  const merged = strictestOf(all.map((r) => parseConstraints(r.constraints_json)));
  if (!isSatisfiable(merged))
    deps.log({ event: 'SLOT_GROUP_UNSATISFIABLE', severity: 'P2', slotGroupId: group.id });
  if (
    JSON.stringify(sortedKeys(merged)) !==
    JSON.stringify(sortedKeys(parseConstraints(group.strictest_constraints_json)))
  )
    await slotGroups.storeStrictestIn(trx, { ...key, id: group.id }, merged);
}
