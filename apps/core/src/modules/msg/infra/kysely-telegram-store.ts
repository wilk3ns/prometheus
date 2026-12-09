import type { TelegramUndeliverableClass } from '@prometheus/infra-ports/telegram';
import { runTx, type Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import {
  UPDATE_LEASE_SECONDS,
  type InboundTurn,
  type TelegramStore,
  type UploadLinkRedemption,
} from '../app/telegram-ports.js';
import { ALL_MARKETING_KINDS, type ConsentLedgerHook } from '../app/ports.js';
import { inboundKeyOf } from '../domain/telegram-update.js';
import { withdrawMarketingIn } from './consent-withdrawal.js';

/** At most this many live (unexpired, unconsumed) upload links per applicant: a flood of photos must not become a flood of rows. */
const MAX_LIVE_UPLOAD_LINKS = 10;
const DEDUPE_RETENTION = '7 days';

/** `msg.telegram_update_dedupe`, `msg.conversation_*` and `msg.vault_upload_deeplink` on the real database. All SQL is parameterised. */
export class KyselyTelegramStore implements TelegramStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly consent: ConsentLedgerHook,
  ) {}

  async claimUpdate(updateId: number): Promise<boolean> {
    // a new id, or a stale lease (claimed, never completed, older than the lease) taken over; a completed row is never re-claimed
    const r = await sql`INSERT INTO msg.telegram_update_dedupe AS t (update_id) VALUES (${updateId})
                         ON CONFLICT (update_id) DO UPDATE SET received_at = now()
                          WHERE t.completed_at IS NULL AND t.received_at < now() - make_interval(secs => ${UPDATE_LEASE_SECONDS})
                         RETURNING 1`.execute(this.db);
    return r.rows.length === 1;
  }

  async completeUpdate(updateId: number, undeliverableClass?: TelegramUndeliverableClass): Promise<void> {
    await sql`UPDATE msg.telegram_update_dedupe SET completed_at = now(), undeliverable_class = ${undeliverableClass ?? null}
               WHERE update_id = ${updateId}`.execute(this.db);
  }

  async badRequestCounts(): Promise<{ readonly last10m: number; readonly last60m: number }> {
    const r = await sql<{ n10: string; n60: string }>`
      SELECT count(*) FILTER (WHERE completed_at > now() - interval '10 minutes')::text AS n10, count(*)::text AS n60
        FROM msg.telegram_update_dedupe
       WHERE undeliverable_class = 'BAD_REQUEST' AND completed_at > now() - interval '60 minutes'`.execute(
      this.db,
    );
    return { last10m: Number(r.rows[0]?.n10 ?? 0), last60m: Number(r.rows[0]?.n60 ?? 0) };
  }

  async releaseUpdate(updateId: number): Promise<void> {
    await sql`DELETE FROM msg.telegram_update_dedupe WHERE update_id = ${updateId}`.execute(this.db);
  }

  async recordInboundTurn(turn: InboundTurn): Promise<void> {
    await runTx(this.db, 'DEFAULT', async (trx) => {
      const thread = await sql<{ id: string }>`
        INSERT INTO msg.conversation_thread (id, applicant_id, last_message_at)
        VALUES (${this.ids.next()}::uuid, ${turn.applicantId}::uuid, now())
        ON CONFLICT (applicant_id) DO UPDATE SET last_message_at = now()
        RETURNING id`.execute(trx);
      const threadId = thread.rows[0]?.id;
      if (threadId === undefined) throw new Error('conversation thread upsert returned no row');
      // the update id is the idempotency key: a replayed update (a released claim, a retried webhook) stores nothing twice
      await sql`
        INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, provider_msg_id, content_scrubbed, idempotency_key)
        VALUES (${this.ids.next()}::uuid, ${threadId}::uuid, ${turn.applicantId}::uuid, 'TELEGRAM', 'INBOUND',
                ${`${turn.chatId}:${turn.messageId}`}, ${turn.scrubbedText}, ${inboundKeyOf(turn.updateId)})
        ON CONFLICT DO NOTHING`.execute(trx);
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

  async mintUploadLink(applicantId: string, tokenSha256: string): Promise<boolean> {
    // the per-applicant advisory lock serialises concurrent mints, so the count below cannot be read by two deliveries at once
    // (READ COMMITTED: the statement after the lock sees every link committed before it). created_at / expires_at both come from the
    // database clock: chk_deeplink_ttl (<= 15 minutes) can never trip on clock skew
    return runTx(this.db, 'DEFAULT', async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tg-upload-link:${applicantId}`}, 0))`.execute(
        trx,
      );
      const r = await sql`
        INSERT INTO msg.vault_upload_deeplink (token_hash, applicant_id, created_at, expires_at)
        SELECT ${tokenSha256}, ${applicantId}::uuid, now(), now() + INTERVAL '15 minutes'
         WHERE (SELECT count(*) FROM msg.vault_upload_deeplink
                 WHERE applicant_id = ${applicantId}::uuid AND consumed_at IS NULL AND expires_at > now()) < ${MAX_LIVE_UPLOAD_LINKS}
        RETURNING 1`.execute(trx);
      return r.rows.length === 1;
    });
  }

  async redeemUploadLink(applicantId: string, tokenSha256: string): Promise<UploadLinkRedemption> {
    const consumed = await sql`
      UPDATE msg.vault_upload_deeplink SET consumed_at = now()
       WHERE token_hash = ${tokenSha256} AND applicant_id = ${applicantId}::uuid AND consumed_at IS NULL AND expires_at > now()
      RETURNING 1`.execute(this.db);
    if (consumed.rows.length === 1) return 'REDEEMED';
    // a foreign or unknown token is indistinguishable from none; the caller's OWN spent or expired token is GONE
    const own = await sql`
      SELECT 1 FROM msg.vault_upload_deeplink WHERE token_hash = ${tokenSha256} AND applicant_id = ${applicantId}::uuid`.execute(
      this.db,
    );
    return own.rows.length === 1 ? 'GONE' : 'NOT_FOUND';
  }

  async withdrawAllMarketing(applicantId: string): Promise<{ readonly withdrawnKinds: number }> {
    const withdrawnKinds = await runTx(this.db, 'DEFAULT', (trx) =>
      withdrawMarketingIn(trx, this.consent, applicantId, ALL_MARKETING_KINDS),
    );
    return { withdrawnKinds };
  }

  async purgeExpired(): Promise<{ readonly updates: number; readonly links: number }> {
    const updates = await sql`DELETE FROM msg.telegram_update_dedupe
                               WHERE received_at < now() - ${DEDUPE_RETENTION}::interval RETURNING 1`.execute(
      this.db,
    );
    const links = await sql`DELETE FROM msg.vault_upload_deeplink
                             WHERE expires_at < now() - INTERVAL '1 day' RETURNING 1`.execute(this.db);
    return { updates: updates.rows.length, links: links.rows.length };
  }
}
