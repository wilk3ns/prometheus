import { runTx, type Database } from '@prometheus/db';
import type { FeedbackSentiment, FeedbackSubjectType } from '@prometheus/contracts';
import { sql } from 'kysely';
import type {
  FatigueDecision,
  EnrichOutcome,
  FeedbackStore,
  NewFeedbackEvent,
  ParentTokenInsert,
  StoredFeedback,
} from '../app/ports.js';
import { FRESH_FATIGUE, type DismissLevel, type FatigueState } from '../domain/fatigue.js';

interface FatigueRow {
  season_code: string | null;
  last_prompt_at: Date | null;
  window_7d_start: Date | null;
  prompts_in_window: number;
  dismiss_level: number;
  dismiss_until: Date | null;
  surface_cooldowns_json: Record<string, string>;
}

const stateOf = (row: FatigueRow): FatigueState => ({
  seasonCode: row.season_code,
  lastPromptAt: row.last_prompt_at,
  window7dStart: row.window_7d_start,
  promptsInWindow: row.prompts_in_window,
  dismissLevel: (row.dismiss_level >= 3 ? 3 : row.dismiss_level <= 0 ? 0 : row.dismiss_level) as DismissLevel,
  dismissUntil: row.dismiss_until,
  surfaceCooldowns: row.surface_cooldowns_json,
});

/**
 * `fb.*` persistence under the `app_core` grants (SELECT / INSERT on the events; no UPDATE of an answer, so an answer is never edited). The
 * household bridge of CB-04 is filled at insert from the applicant's own fraud signal row (`phone_hmac`, `card_fingerprint_hmac`): the engine
 * never sees a phone number or a card.
 */
export class KyselyFeedbackStore implements FeedbackStore {
  constructor(private readonly db: Database) {}

  async withFatigue<T>(applicantId: string, decide: (state: FatigueState) => FatigueDecision<T>): Promise<T> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      await sql`INSERT INTO fb.feedback_fatigue_state (applicant_id) VALUES (${applicantId}::uuid)
                ON CONFLICT (applicant_id) DO NOTHING`.execute(trx);
      const row = (
        await sql<FatigueRow>`
          SELECT season_code, last_prompt_at, window_7d_start, prompts_in_window, dismiss_level, dismiss_until, surface_cooldowns_json
            FROM fb.feedback_fatigue_state WHERE applicant_id = ${applicantId}::uuid FOR UPDATE`.execute(trx)
      ).rows[0];
      const decision = decide(row === undefined ? FRESH_FATIGUE : stateOf(row));
      const next = decision.next;
      if (next !== undefined)
        await sql`
          UPDATE fb.feedback_fatigue_state
             SET season_code = ${next.seasonCode}, last_prompt_at = ${next.lastPromptAt},
                 window_7d_start = ${next.window7dStart}, prompts_in_window = ${next.promptsInWindow},
                 dismiss_level = ${next.dismissLevel}, dismiss_until = ${next.dismissUntil},
                 surface_cooldowns_json = ${JSON.stringify(next.surfaceCooldowns)}::jsonb, updated_at = now()
           WHERE applicant_id = ${applicantId}::uuid`.execute(trx);
      return decision.result;
    });
  }

  async insertEvent(e: NewFeedbackEvent): Promise<{ readonly id: string; readonly created: boolean }> {
    const inserted = (
      await sql<{ id: string }>`
        INSERT INTO fb.ai_feedback_event
          (id, applicant_id, order_id, respondent_role, subject_type, target_id, surface_code, sentiment, reason_codes,
           comment_redacted, route, phone_hmac, card_fingerprint_hmac)
        SELECT ${e.id}::uuid, ${e.applicantId}::uuid, ${e.orderId}::uuid, ${e.respondentRole}, ${e.subjectType}, ${e.targetId},
               ${e.surfaceCode}, ${e.sentiment}, ${sql.val([...e.reasonCodes])}::text[], ${e.commentRedacted}, ${e.route},
               f.phone_hmac, f.card_fingerprint_hmac
          FROM (SELECT 1) one
          LEFT JOIN commerce.fraud_identity_signal f ON f.applicant_id = ${e.applicantId}::uuid
        ON CONFLICT ON CONSTRAINT uq_fb_event DO NOTHING
        RETURNING id`.execute(this.db)
    ).rows[0];
    if (inserted !== undefined) return { id: inserted.id, created: true };
    // the subject was already answered: the first answer stands
    const first = (
      await sql<{ id: string }>`
        SELECT id FROM fb.ai_feedback_event
         WHERE applicant_id = ${e.applicantId}::uuid AND respondent_role = ${e.respondentRole}
           AND order_id IS NOT DISTINCT FROM ${e.orderId}::uuid AND subject_type = ${e.subjectType}
           AND target_id = ${e.targetId} AND surface_code = ${e.surfaceCode}`.execute(this.db)
    ).rows[0];
    if (first === undefined) throw new Error('feedback event vanished after a unique conflict');
    return { id: first.id, created: false };
  }

  async findEvent(applicantId: string, id: string): Promise<StoredFeedback | undefined> {
    const r = (
      await sql<{
        id: string;
        subject_type: FeedbackSubjectType;
        target_id: string;
        surface_code: string;
        sentiment: FeedbackSentiment;
        reason_codes: string[];
        comment_redacted: string | null;
        created_at: Date;
      }>`
        SELECT id, subject_type, target_id, surface_code, sentiment, reason_codes, comment_redacted, created_at
          FROM fb.ai_feedback_event
         WHERE id = ${id}::uuid AND applicant_id = ${applicantId}::uuid AND respondent_role = 'APPLICANT'`.execute(
        this.db,
      )
    ).rows[0];
    return r === undefined
      ? undefined
      : {
          id: r.id,
          subjectType: r.subject_type,
          targetId: r.target_id,
          surfaceCode: r.surface_code,
          sentiment: r.sentiment,
          reasonCodes: r.reason_codes,
          commentRedacted: r.comment_redacted,
          createdAt: r.created_at,
        };
  }

  async enrichEvent(
    applicantId: string,
    id: string,
    patch: Parameters<FeedbackStore['enrichEvent']>[2],
  ): Promise<EnrichOutcome> {
    const setReasons = patch.reasonCodes !== undefined;
    const setComment = patch.comment !== undefined;
    const outcome = (
      await sql<{ outcome: EnrichOutcome }>`
        SELECT fb.fn_enrich_feedback(${applicantId}::uuid, ${id}::uuid, ${setReasons}, ${sql.val([...(patch.reasonCodes ?? [])])}::text[],
                                     ${setComment}, ${patch.comment ?? null}::varchar) AS outcome`.execute(
        this.db,
      )
    ).rows[0]?.outcome;
    if (outcome === undefined) throw new Error('fb.fn_enrich_feedback returned nothing');
    return outcome;
  }

  async insertImplicit(s: Parameters<FeedbackStore['insertImplicit']>[0]): Promise<void> {
    await sql`
      INSERT INTO fb.ai_implicit_signal (id, applicant_id, signal_kind, subject_type, target_id, value_num)
      VALUES (${s.id}::uuid, ${s.applicantId}::uuid, ${s.kind}, ${s.subjectType}, ${s.targetId}, ${s.valueNum})`.execute(
      this.db,
    );
  }

  async insertParentToken(
    row: Parameters<FeedbackStore['insertParentToken']>[0],
  ): Promise<ParentTokenInsert> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      // READ COMMITTED: two concurrent mints would both count 4 and both insert. The transaction-scoped lock on the order serialises them, and the
      // count below is a NEW statement (a fresh snapshot) taken after the lock is held.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`pfb:${row.orderId}`}, 0))`.execute(trx);
      const window = (
        await sql<{ held: string; retry_after: number | null }>`
          SELECT count(*) AS held,
                 ceil(extract(epoch FROM min(created_at) + make_interval(secs => ${row.windowSeconds}) - now()))::int AS retry_after
            FROM fb.parent_feedback_token
           WHERE order_id = ${row.orderId}::uuid AND created_at > now() - make_interval(secs => ${row.windowSeconds})`.execute(
          trx,
        )
      ).rows[0];
      if (Number(window?.held ?? 0) >= row.maxPerOrder)
        return { stored: false, retryAfterSeconds: Math.max(1, window?.retry_after ?? row.windowSeconds) };
      await sql`
        INSERT INTO fb.parent_feedback_token (token_sha256, applicant_id, order_id, expires_at)
        VALUES (${row.sha256}, ${row.applicantId}::uuid, ${row.orderId}::uuid, now() + make_interval(secs => ${row.ttlSeconds}))`.execute(
        trx,
      );
      return { stored: true };
    });
  }

  async purgeParentTokens(): Promise<number> {
    const deleted = await sql`
      DELETE FROM fb.parent_feedback_token WHERE expires_at < now() - interval '1 day'`.execute(this.db);
    return Number(deleted.numAffectedRows ?? 0);
  }

  async consumeParentToken(
    sha256: string,
  ): Promise<{ readonly applicantId: string; readonly orderId: string } | undefined> {
    const r = (
      await sql<{ applicant_id: string; order_id: string }>`
        UPDATE fb.parent_feedback_token SET consumed_at = now()
         WHERE token_sha256 = ${sha256} AND consumed_at IS NULL AND expires_at > now()
        RETURNING applicant_id, order_id`.execute(this.db)
    ).rows[0];
    return r === undefined ? undefined : { applicantId: r.applicant_id, orderId: r.order_id };
  }
}
