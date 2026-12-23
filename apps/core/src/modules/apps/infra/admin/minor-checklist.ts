import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { checklistFor, type BlueprintPayload } from '../../domain/blueprint.js';
import {
  mergeChecklistItemIn,
  type ChecklistItemDeps,
  type SlotGroupRow,
  type SlotGroupWrites,
} from '../checklist-items.js';
import { syncReadinessIn } from '../checklist-store.js';

/**
 * ENG-T8 S-3: an ops correction made the student a minor, so their unsubmitted applications owe what the blueprint asks of a minor (the consent forms, the documents mandatory for minors only). Runs INSIDE
 * the correction's admin transaction, after its commerce effects (L2, L3): the definer locks the applications (L4, ascending) and turns `is_minor` of their frozen snapshot, then the checklists that
 * already exist are extended in `requirement_code` order. An application still resolving has no blueprint yet: WF-02 reads the corrected snapshot under the same row lock when it applies one.
 */
export class KyselyMinorChecklist {
  constructor(private readonly deps: ChecklistItemDeps) {}

  /** The ids of the unsubmitted applications that now count the student as a minor. */
  async extendForMinor(
    tx: TxScope,
    input: { readonly adminId: string; readonly challengeSha256: string; readonly applicantId: string },
  ): Promise<readonly string[]> {
    const trx = toKysely(tx);
    const { rows } = await sql<{ id: string }>`
      SELECT m AS id FROM apps.api_mark_snapshots_minor(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.applicantId}::uuid) m`.execute(
      trx,
    );
    const ids = rows.map((r) => r.id).sort();
    if (ids.length === 0) return ids;
    const resolved = await trx
      .selectFrom('apps.application as a')
      .innerJoin('apps.compiled_blueprint as b', 'b.id', 'a.compiled_blueprint_id')
      .select(['a.id', 'b.payload_json'])
      .where('a.id', 'in', ids)
      .where('a.status', 'in', ['COLLECTING_DOCS', 'READY_TO_SUBMIT'])
      .orderBy('a.id')
      .execute();
    const slotGroups = this.correctionSlotGroups(input);
    for (const a of resolved) {
      const payload = a.payload_json as unknown as BlueprintPayload;
      const draft = checklistFor(payload, true);
      const deadline = new Date(payload.layers.program.app_window_close_at);
      for (const item of draft)
        await mergeChecklistItemIn(
          trx,
          this.deps,
          {
            applicantId: input.applicantId,
            applicationId: a.id,
            item,
            deadline,
          },
          slotGroups,
        );
      const mandatory = draft.filter((d) => d.is_mandatory).map((d) => d.requirement_code);
      if (mandatory.length > 0)
        await trx
          .updateTable('apps.checklist_item')
          .set({ is_mandatory: true, updated_at: sql`now()` })
          .where('application_id', '=', a.id)
          .where('requirement_code', 'in', mandatory)
          .where('is_mandatory', '=', false)
          .execute();
      await syncReadinessIn(trx, a.id);
    }
    return ids;
  }

  /** The ops-api login may lock a slot group and nothing more: both writes go through the definer, which re-checks that this transaction corrected this student. */
  private correctionSlotGroups(proof: {
    readonly adminId: string;
    readonly challengeSha256: string;
  }): SlotGroupWrites {
    const write = async (
      trx: Parameters<SlotGroupWrites['upsertIn']>[0],
      key: { readonly applicantId: string; readonly requirementCode: string },
      strictest: string | null,
    ): Promise<SlotGroupRow> => {
      const { rows } = await sql<SlotGroupRow>`
        SELECT id, strictest_constraints_json
          FROM apps.api_minor_slot_group(${proof.adminId}::uuid, ${proof.challengeSha256}::bpchar, ${key.applicantId}::uuid, ${this.deps.ids.next()}::uuid, ${key.requirementCode}, ${strictest}::jsonb)`.execute(
        trx,
      );
      const row = rows[0];
      if (row === undefined) throw new Error('api_minor_slot_group answered no row');
      return row;
    };
    return {
      upsertIn: (trx, key) => write(trx, key, null),
      storeStrictestIn: async (trx, group, strictest) => {
        await write(trx, group, JSON.stringify(strictest));
      },
    };
  }
}
