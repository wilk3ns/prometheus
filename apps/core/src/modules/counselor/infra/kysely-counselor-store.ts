import { runTx, type Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import { admitTurn, TURN_RESERVE_MICROS, type QuotaPhase } from '../domain/quota.js';
import type { HistoryMessage } from '../domain/turn-input.js';
import {
  CLAIM_WINDOW_SECONDS,
  type AdmissionOutcome,
  type AdmissionTicket,
  type ClaimResult,
  type CounselorHistoryReader,
  type HistoryRow,
  type CounselorStore,
  type InboundClaim,
  type ReplyRecord,
  type StoredReply,
  type ThreadState,
} from '../app/ports.js';

/** Advisory-lock class of the per-applicant counselor quota (TC-19 F-14: `pg_advisory_xact_lock(7418, hashtext(applicant_id))`). */
const QUOTA_LOCK_CLASS = 7418;
const HISTORY_LIMIT = 10;
const STUDENT_WINDOW = 6;

const ROLE_OF: Readonly<Record<string, HistoryMessage['role']>> = {
  INBOUND: 'STUDENT',
  OUTBOUND_AI: 'AI',
  OUTBOUND_HUMAN: 'STAFF',
};

const CLAIM_RESULTS: ReadonlySet<string> = new Set([
  'PASSED',
  'REPAIRED',
  'FALLBACK_SAFE',
  'BLOCKED',
  'HUMAN_ESCALATED',
]);
const claimResultOf = (stored: string): ClaimResult =>
  CLAIM_RESULTS.has(stored) ? (stored as ClaimResult) : 'BLOCKED';

type Trx = Transaction<DB>;

/**
 * The counselor's persistence over `msg.conversation_*` and `econ.counselor_usage` (app_core grants only). The quota admission is ONE
 * transaction under an advisory lock per applicant, so two concurrent turns can never both pass the same cap.
 */
export class KyselyCounselorStore implements CounselorStore, CounselorHistoryReader {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
  ) {}

  async takeoverActive(applicantId: string): Promise<boolean> {
    const { rows } = await sql<{ active: boolean }>`
      SELECT human_takeover_active AS active FROM msg.conversation_thread WHERE applicant_id = ${applicantId}::uuid`.execute(
      this.db,
    );
    return rows[0]?.active === true;
  }

  async readHistory(
    applicantId: string,
    limit: number,
    before: string | undefined,
  ): Promise<readonly HistoryRow[]> {
    const { rows } = await sql<{
      id: string;
      direction: string;
      channel: string;
      content_scrubbed: string;
      is_ai_generated: boolean;
      claim_validator_result: string;
      grounded_sources_json: unknown;
      created_at: Date;
    }>`SELECT id, direction, channel, content_scrubbed, is_ai_generated, claim_validator_result, grounded_sources_json, created_at
         FROM msg.conversation_message
        WHERE applicant_id = ${applicantId}::uuid AND (${before ?? null}::uuid IS NULL OR id < ${before ?? null}::uuid)
        ORDER BY id DESC
        LIMIT ${limit}`.execute(this.db);
    return rows.map((r) => ({
      id: r.id,
      direction: r.direction,
      channel: r.channel,
      text: r.content_scrubbed,
      isAiGenerated: r.is_ai_generated,
      claimValidatorResult: r.claim_validator_result,
      grounded: r.grounded_sources_json,
      createdAt: r.created_at,
    }));
  }

  async readState(applicantId: string, inboundKey: string): Promise<ThreadState> {
    const thread = (
      await sql<{ id: string; human_takeover_active: boolean; ai_disclosure_shown_at: Date | null }>`
        SELECT id, human_takeover_active, ai_disclosure_shown_at FROM msg.conversation_thread
         WHERE applicant_id = ${applicantId}::uuid`.execute(this.db)
    ).rows[0];
    const answered = (
      await sql<{
        id: string;
        content_scrubbed: string;
        claim_validator_result: string;
        is_ai_generated: boolean;
      }>`
        SELECT id, content_scrubbed, claim_validator_result, is_ai_generated FROM msg.conversation_message
         WHERE applicant_id = ${applicantId}::uuid AND idempotency_key = ${`out:${inboundKey}`}`.execute(
        this.db,
      )
    ).rows[0];
    if (thread === undefined)
      return {
        answered: null,
        takeoverActive: false,
        disclosureShown: false,
        history: [],
        recentStudentTexts: [],
      };
    const history = await sql<{ direction: string; content_scrubbed: string }>`
      SELECT direction, content_scrubbed FROM (
        SELECT direction, content_scrubbed, created_at, id FROM msg.conversation_message
         WHERE thread_id = ${thread.id}::uuid AND idempotency_key <> ${inboundKey}
           AND idempotency_key <> ${`out:${inboundKey}`} AND direction IN ('INBOUND','OUTBOUND_AI','OUTBOUND_HUMAN')
         ORDER BY created_at DESC, id DESC LIMIT ${HISTORY_LIMIT}) recent
       ORDER BY created_at ASC, id ASC`.execute(this.db);
    const students = await sql<{ content_scrubbed: string }>`
      SELECT content_scrubbed FROM (
        SELECT content_scrubbed, created_at, id FROM msg.conversation_message
         WHERE thread_id = ${thread.id}::uuid AND direction = 'INBOUND' AND idempotency_key <> ${inboundKey}
         ORDER BY created_at DESC, id DESC LIMIT ${STUDENT_WINDOW}) recent
       ORDER BY created_at ASC, id ASC`.execute(this.db);
    return {
      answered:
        answered === undefined
          ? null
          : {
              text: answered.content_scrubbed,
              result: claimResultOf(answered.claim_validator_result),
              isAiGenerated: answered.is_ai_generated,
              messageId: answered.id,
            },
      takeoverActive: thread.human_takeover_active,
      disclosureShown: thread.ai_disclosure_shown_at !== null,
      history: history.rows.map((r) => ({
        role: ROLE_OF[r.direction] ?? 'STUDENT',
        text: r.content_scrubbed,
      })),
      recentStudentTexts: students.rows.map((r) => r.content_scrubbed),
    };
  }

  private async threadIn(trx: Trx, applicantId: string): Promise<string> {
    const row = (
      await sql<{ id: string }>`
        INSERT INTO msg.conversation_thread (id, applicant_id, last_message_at)
        VALUES (${this.ids.next()}::uuid, ${applicantId}::uuid, now())
        ON CONFLICT (applicant_id) DO UPDATE SET last_message_at = now()
        RETURNING id`.execute(trx)
    ).rows[0];
    if (row === undefined) throw new Error('conversation thread upsert returned no row');
    return row.id;
  }

  async recordInbound(args: {
    readonly applicantId: string;
    readonly inboundKey: string;
    readonly scrubbedText: string;
  }): Promise<void> {
    await runTx(this.db, 'DEFAULT', async (trx) => {
      const threadId = await this.threadIn(trx, args.applicantId);
      await sql`
        INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, idempotency_key)
        VALUES (${this.ids.next()}::uuid, ${threadId}::uuid, ${args.applicantId}::uuid, 'WEB', 'INBOUND',
                ${args.scrubbedText}, ${args.inboundKey})
        ON CONFLICT (idempotency_key) DO NOTHING`.execute(trx);
    });
  }

  async admit(applicantId: string, claim?: InboundClaim): Promise<AdmissionOutcome> {
    return runTx(this.db, 'DEFAULT', async (trx): Promise<AdmissionOutcome> => {
      await sql`SELECT pg_advisory_xact_lock(${QUOTA_LOCK_CLASS}::int, hashtext(${applicantId}::text))`.execute(
        trx,
      );
      // under the lock, before any quota is read: a key that is already answered (or being answered) is not a new turn
      if (claim !== undefined) {
        const prior = await this.priorClaim(trx, applicantId, claim.inboundKey);
        if (prior !== undefined) return prior;
      }
      const who = (
        await sql<{
          status: string;
        }>`SELECT status FROM identity.applicant WHERE id = ${applicantId}::uuid`.execute(trx)
      ).rows[0];
      if (who === undefined) return { kind: 'DENIED', reason: 'DAILY_TURN_CAP' };
      // PAID iff ACTIVE_APPLICANT, with the season of the newest application that is still open; no open application = still PREPAY
      const season =
        who.status === 'ACTIVE_APPLICANT'
          ? ((
              await sql<{ admission_season: string }>`
                SELECT admission_season FROM apps.application
                 WHERE applicant_id = ${applicantId}::uuid AND closed_at IS NULL
                 ORDER BY created_at DESC LIMIT 1`.execute(trx)
            ).rows[0]?.admission_season ?? null)
          : null;
      const phase: QuotaPhase = season === null ? 'PREPAY' : 'PAID';
      const today = (
        await sql<{ d: string }>`SELECT to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d`.execute(
          trx,
        )
      ).rows[0]?.d;
      if (today === undefined) throw new Error('no UTC date');
      const row = (
        await sql<{ turns: number }>`
          INSERT INTO econ.counselor_usage (applicant_id, day_utc, phase, season_code)
          VALUES (${applicantId}::uuid, ${today}::date, ${phase}, ${season})
          ON CONFLICT ON CONSTRAINT uq_counselor_usage DO UPDATE SET updated_at = now()
          RETURNING turns`.execute(trx)
      ).rows[0];
      const used =
        phase === 'PREPAY'
          ? await prepayMicros(trx, applicantId)
          : await seasonMicros(trx, applicantId, season ?? '');
      const decision = admitTurn({ phase, dailyTurns: row?.turns ?? 0, spentAndReservedMicros: used });
      if (decision.kind === 'DENIED') return decision;
      if (claim !== undefined) {
        const threadId = await this.threadIn(trx, applicantId);
        await sql`
          INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, idempotency_key)
          VALUES (${this.ids.next()}::uuid, ${threadId}::uuid, ${applicantId}::uuid, 'WEB', 'INBOUND', ${claim.scrubbedText},
                  ${claim.inboundKey})
          ON CONFLICT (idempotency_key) DO NOTHING`.execute(trx);
      }
      await sql`
        UPDATE econ.counselor_usage
           SET reserved_usd_micros = reserved_usd_micros + ${TURN_RESERVE_MICROS}, turns = turns + 1, updated_at = now()
         WHERE applicant_id = ${applicantId}::uuid AND day_utc = ${today}::date AND phase = ${phase}
           AND season_code IS NOT DISTINCT FROM ${season}`.execute(trx);
      return { kind: 'ADMITTED', ticket: { applicantId, dayUtc: today, phase, seasonCode: season } };
    });
  }

  /**
   * The state of an inbound key already stored for this applicant: its reply (`REPLAY`), a claim younger than the window and without a reply
   * (`IN_FLIGHT`), or nothing / an abandoned claim (`undefined`: admit it; the stale reservation of the crashed turn stays charged, F-14).
   */
  private async priorClaim(
    trx: Trx,
    applicantId: string,
    inboundKey: string,
  ): Promise<AdmissionOutcome | undefined> {
    const answered = (
      await sql<{
        id: string;
        content_scrubbed: string;
        claim_validator_result: string;
        is_ai_generated: boolean;
      }>`
        SELECT id, content_scrubbed, claim_validator_result, is_ai_generated FROM msg.conversation_message
         WHERE applicant_id = ${applicantId}::uuid AND idempotency_key = ${`out:${inboundKey}`}`.execute(trx)
    ).rows[0];
    if (answered !== undefined)
      return {
        kind: 'REPLAY',
        reply: {
          text: answered.content_scrubbed,
          result: claimResultOf(answered.claim_validator_result),
          isAiGenerated: answered.is_ai_generated,
          messageId: answered.id,
        },
      };
    const claimed = (
      await sql<{ fresh: boolean }>`
        SELECT created_at > now() - make_interval(secs => ${CLAIM_WINDOW_SECONDS}) AS fresh
          FROM msg.conversation_message
         WHERE applicant_id = ${applicantId}::uuid AND idempotency_key = ${inboundKey}`.execute(trx)
    ).rows[0];
    return claimed?.fresh === true ? { kind: 'IN_FLIGHT' } : undefined;
  }

  async settle(ticket: AdmissionTicket, measuredMicros: number): Promise<void> {
    await sql`
      UPDATE econ.counselor_usage
         SET reserved_usd_micros = GREATEST(0, reserved_usd_micros - ${TURN_RESERVE_MICROS}),
             spent_usd_micros = spent_usd_micros + ${measuredMicros}, updated_at = now()
       WHERE applicant_id = ${ticket.applicantId}::uuid AND day_utc = ${ticket.dayUtc}::date AND phase = ${ticket.phase}
         AND season_code IS NOT DISTINCT FROM ${ticket.seasonCode}`.execute(this.db);
  }

  async recordReply(record: ReplyRecord): Promise<StoredReply> {
    return runTx(this.db, 'DEFAULT', async (trx): Promise<StoredReply> => {
      const threadId = await this.threadIn(trx, record.applicantId);
      const model = record.modelServed;
      const direction = model === null ? 'SYSTEM' : 'OUTBOUND_AI';
      await sql`
        INSERT INTO msg.conversation_message
          (id, thread_id, applicant_id, channel, direction, content_scrubbed, is_ai_generated, model_provider, model_version,
           prompt_version, grounded_sources_json, claim_validator_result, idempotency_key)
        VALUES (${this.ids.next()}::uuid, ${threadId}::uuid, ${record.applicantId}::uuid, ${record.channel}, ${direction},
                ${record.text}, ${model !== null}, ${model?.provider ?? null}, ${model?.model ?? null}, ${model?.promptVersion ?? null},
                ${JSON.stringify(record.grounded)}::jsonb, ${record.result}, ${`out:${record.inboundKey}`})
        ON CONFLICT (idempotency_key) DO NOTHING`.execute(trx);
      const stored = (
        await sql<{
          id: string;
          content_scrubbed: string;
          claim_validator_result: string;
          is_ai_generated: boolean;
        }>`
          SELECT id, content_scrubbed, claim_validator_result, is_ai_generated FROM msg.conversation_message
           WHERE applicant_id = ${record.applicantId}::uuid AND idempotency_key = ${`out:${record.inboundKey}`}`.execute(
          trx,
        )
      ).rows[0];
      if (stored === undefined) throw new Error('conversation reply vanished after insert');
      return {
        text: stored.content_scrubbed,
        result: claimResultOf(stored.claim_validator_result),
        isAiGenerated: stored.is_ai_generated,
        messageId: stored.id,
      };
    });
  }

  async markDisclosureShown(applicantId: string): Promise<void> {
    await sql`
      INSERT INTO msg.conversation_thread (id, applicant_id, ai_disclosure_shown_at)
      VALUES (${this.ids.next()}::uuid, ${applicantId}::uuid, now())
      ON CONFLICT (applicant_id) DO UPDATE
        SET ai_disclosure_shown_at = coalesce(msg.conversation_thread.ai_disclosure_shown_at, now())`.execute(
      this.db,
    );
  }
}

/** PREPAY lifetime: the applicant's own spent + reserved, plus the larger unexpired tombstone of a deleted account with the same anchor or e-mail. */
async function prepayMicros(trx: Trx, applicantId: string): Promise<number> {
  const own = (
    await sql<{ n: string }>`
      SELECT coalesce(sum(spent_usd_micros + reserved_usd_micros), 0)::text AS n FROM econ.counselor_usage
       WHERE applicant_id = ${applicantId}::uuid AND phase = 'PREPAY'`.execute(trx)
  ).rows[0];
  const inherited = (
    await sql<{ n: string }>`
      SELECT coalesce(max(t.counselor_prepay_usd_micros), 0)::text AS n
        FROM intake.quota_tombstone t JOIN identity.applicant a ON a.id = ${applicantId}::uuid
       WHERE t.expires_at > now()
         AND ((t.signal_kind = 'ANCHOR' AND t.signal_hmac = a.identity_anchor_hmac)
           OR (t.signal_kind = 'EMAIL' AND t.signal_hmac = a.email_canonical_hmac))`.execute(trx)
  ).rows[0];
  return Number(own?.n ?? 0) + Number(inherited?.n ?? 0);
}

async function seasonMicros(trx: Trx, applicantId: string, season: string): Promise<number> {
  const r = (
    await sql<{ n: string }>`
      SELECT coalesce(sum(spent_usd_micros + reserved_usd_micros), 0)::text AS n FROM econ.counselor_usage
       WHERE applicant_id = ${applicantId}::uuid AND phase = 'PAID' AND season_code = ${season}`.execute(trx)
  ).rows[0];
  return Number(r?.n ?? 0);
}
