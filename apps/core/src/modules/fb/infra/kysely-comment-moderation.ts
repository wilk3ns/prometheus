import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type { CommentModerationPort } from '../app/ports.js';

/**
 * The write side of comment moderation (TQ6). The ops-api login holds no UPDATE on `fb.ai_feedback_event.comment_redacted`: the only way a stored
 * comment changes is `fb.fn_redact_comment`, a migrator-owned definer that writes the constant `[REMOVED]` and nothing else.
 */
export class KyselyCommentModeration implements CommentModerationPort {
  async redactComment(
    tx: TxScope,
    input: { eventId: string; adminId: string; challengeSha256: string; reason: string },
  ): Promise<boolean> {
    const r = await sql<{ redacted: boolean }>`
      SELECT fb.fn_redact_comment(${input.eventId}::uuid, ${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.reason}) AS redacted`.execute(
      toKysely(tx),
    );
    return r.rows[0]?.redacted === true;
  }
}
