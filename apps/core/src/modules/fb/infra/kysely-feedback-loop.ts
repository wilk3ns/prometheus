import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';

/** Where a stored feedback comment stands: never typed, typed and visible, or replaced by the moderation constant. */
export type CommentState = 'NONE' | 'PRESENT' | 'REMOVED';

/**
 * The fb module's side of the Looking Glass loop actions (ENG-T6 M7), INSIDE the admin's transaction: the facts the loop needs about one event, and the compare-and-swap of its
 * `loop_resolved_*` columns (the only two columns the ops-api login may update on `fb.ai_feedback_event`). The comment itself changes only through `fb.fn_redact_comment`.
 */
export class KyselyFeedbackLoop {
  async find(
    tx: TxScope,
    eventId: string,
  ): Promise<
    | {
        readonly applicantId: string;
        readonly subjectType: string;
        readonly loopResolved: boolean;
        readonly comment: CommentState;
      }
    | undefined
  > {
    const row = (
      await sql<{
        applicant_id: string;
        subject_type: string;
        loop_resolved: boolean;
        comment_redacted: string | null;
      }>`
        SELECT applicant_id, subject_type, (loop_resolved_at IS NOT NULL) AS loop_resolved, comment_redacted
          FROM fb.ai_feedback_event WHERE id = ${eventId}::uuid`.execute(toKysely(tx))
    ).rows[0];
    if (row === undefined) return undefined;
    return {
      applicantId: row.applicant_id,
      subjectType: row.subject_type,
      loopResolved: row.loop_resolved,
      comment:
        row.comment_redacted === null ? 'NONE' : row.comment_redacted === '[REMOVED]' ? 'REMOVED' : 'PRESENT',
    };
  }

  async resolveLoop(
    tx: TxScope,
    input: { readonly eventId: string; readonly adminId: string },
  ): Promise<'RESOLVED' | 'ALREADY_RESOLVED' | 'NOT_FOUND'> {
    const db = toKysely(tx);
    const won = await sql`
      UPDATE fb.ai_feedback_event SET loop_resolved_at = now(), loop_resolved_by_admin_id = ${input.adminId}::uuid
       WHERE id = ${input.eventId}::uuid AND loop_resolved_at IS NULL RETURNING id`.execute(db);
    if (won.rows.length === 1) return 'RESOLVED';
    const exists = await sql`SELECT 1 FROM fb.ai_feedback_event WHERE id = ${input.eventId}::uuid`.execute(
      db,
    );
    return exists.rows.length === 1 ? 'ALREADY_RESOLVED' : 'NOT_FOUND';
  }
}
