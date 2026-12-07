import { asTxScope, runTx, toKysely, type Database, type TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import { retryDelayMs } from '../domain/backoff.js';
import type { DeliveryEvent } from '../domain/resend-events.js';
import type {
  EnqueueRequest,
  HardBounceResult,
  Locale,
  OutboxRow,
  OutboxStore,
  RecipientRole,
} from '../app/ports.js';
import type { OutboxChannel, Purpose } from '../domain/gate.js';
import type { ApplyOutcome, DeliveryHooks, DeliveryStore } from '../app/webhook-service.js';

type Trx = Transaction<DB>;

interface RawRow {
  id: string;
  idempotency_key: string;
  applicant_id: string | null;
  delivery_group_key: string | null;
  recipient_role: RecipientRole;
  channel: OutboxChannel;
  purpose: Purpose;
  recipient_hmac: string;
  recipient_override_ciphertext: Buffer | null;
  template_key: string;
  locale: Locale;
  payload_json: Record<string, string>;
  list_unsubscribe: boolean;
  attempts: number;
}

const toRow = (r: RawRow): OutboxRow => ({
  id: r.id,
  idempotencyKey: r.idempotency_key,
  applicantId: r.applicant_id,
  deliveryGroupKey: r.delivery_group_key,
  recipientRole: r.recipient_role,
  channel: r.channel,
  purpose: r.purpose,
  recipientHmac: r.recipient_hmac.trim(),
  ciphertext: r.recipient_override_ciphertext,
  templateKey: r.template_key,
  locale: r.locale,
  payload: r.payload_json,
  listUnsubscribe: r.list_unsubscribe,
  attempts: r.attempts,
});

/**
 * SQL of the outbox, the delivery groups, the suppression list and the webhook ledger (migration 0017 section C). Every statement is
 * parameterised; the address of an APPLICANT row is read from the account at send time, the address of a GUARDIAN / PAYER row only
 * exists sealed (NULLed on DELIVERED / BOUNCED_HARD / SUPPRESSED / FAILED).
 */
export class KyselyOutboxStore implements OutboxStore, DeliveryStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
  ) {}

  async enqueueIn(
    tx: TxScope,
    req: EnqueueRequest,
    recipientHmac: string,
    sealed: ((id: string) => Buffer) | null,
  ): Promise<'ENQUEUED' | 'DUPLICATE'> {
    const trx = toKysely(tx);
    if (req.group !== undefined)
      await sql`INSERT INTO msg.delivery_group (group_key, kind, order_id, application_id)
                VALUES (${req.group.key}, ${req.group.kind}, ${req.group.orderId ?? null}::uuid, ${req.group.applicationId ?? null}::uuid)
                ON CONFLICT (group_key) DO NOTHING`.execute(trx);
    const id = this.ids.next();
    const unsub = req.purpose === 'MARKETING' && req.channel === 'EMAIL';
    const r = await sql<{ id: string }>`
      INSERT INTO msg.outbox (id, idempotency_key, delivery_group_key, applicant_id, order_id, application_id, recipient_role, channel,
                              purpose, recipient_hmac, recipient_override_ciphertext, template_key, locale, payload_json, list_unsubscribe,
                              next_attempt_at)
      VALUES (${id}::uuid, ${req.idempotencyKey}, ${req.group?.key ?? null}, ${req.applicantId}::uuid, ${req.orderId ?? null}::uuid,
              ${req.applicationId ?? null}::uuid, ${req.recipient.role}, ${req.channel}, ${req.purpose}, ${recipientHmac},
              ${sealed === null ? null : sealed(id)}, ${req.templateKey}, ${req.locale}, ${JSON.stringify(req.payload)}::jsonb, ${unsub}, now())
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id`.execute(trx);
    return r.rows.length === 1 ? 'ENQUEUED' : 'DUPLICATE';
  }

  async claimDue(now: Date, limit: number, leaseMs: number): Promise<readonly OutboxRow[]> {
    const lease = new Date(now.getTime() + leaseMs);
    const r = await sql<RawRow>`
      UPDATE msg.outbox o SET status = 'SENDING', attempts = o.attempts + 1, next_attempt_at = ${lease}
       WHERE o.id IN (SELECT id FROM msg.outbox
                       WHERE status IN ('QUEUED','BOUNCED_SOFT','SENDING') AND next_attempt_at <= ${now}
                       ORDER BY next_attempt_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING o.id, o.idempotency_key, o.applicant_id, o.delivery_group_key, o.recipient_role, o.channel, o.purpose, o.recipient_hmac,
                o.recipient_override_ciphertext, o.template_key, o.locale, o.payload_json, o.list_unsubscribe, o.attempts`.execute(
      this.db,
    );
    return r.rows.map(toRow);
  }

  async applicantEmail(applicantId: string): Promise<string | null> {
    const r = await sql<{
      personal_email: string;
    }>`SELECT personal_email FROM identity.applicant WHERE id = ${applicantId}::uuid`.execute(this.db);
    return r.rows[0]?.personal_email ?? null;
  }

  async gateFacts(
    row: OutboxRow,
  ): Promise<{ latestMarketingConsent: boolean | null; emailSuppressed: boolean }> {
    const kind = `MARKETING_${row.channel === 'IN_APP' ? 'EMAIL' : row.channel}`;
    const consent =
      row.purpose === 'MARKETING' && row.applicantId !== null
        ? await sql<{ granted: boolean }>`SELECT granted FROM identity.consent_record
            WHERE applicant_id = ${row.applicantId}::uuid AND consent_kind = ${kind}
            ORDER BY created_at DESC, id DESC LIMIT 1`.execute(this.db)
        : undefined;
    const suppressed =
      await sql`SELECT 1 FROM msg.email_suppression WHERE recipient_hmac = ${row.recipientHmac}`.execute(
        this.db,
      );
    return {
      latestMarketingConsent: consent?.rows[0]?.granted ?? null,
      emailSuppressed: row.channel === 'EMAIL' && suppressed.rows.length > 0,
    };
  }

  async markSent(id: string, providerMessageId: string, now: Date): Promise<void> {
    await sql`UPDATE msg.outbox SET status = 'SENT', provider_message_id = ${providerMessageId}, sent_at = ${now}, next_attempt_at = NULL,
                last_error_code = NULL WHERE id = ${id}::uuid AND status = 'SENDING'`.execute(this.db);
  }

  markSuppressed(id: string, reason: string, now: Date): Promise<HardBounceResult> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const r = await sql<{ delivery_group_key: string | null }>`
        UPDATE msg.outbox SET status = 'SUPPRESSED', recipient_override_ciphertext = NULL, next_attempt_at = NULL, last_error_code = ${reason}
         WHERE id = ${id}::uuid AND status = 'SENDING' RETURNING delivery_group_key`.execute(trx);
      const group = r.rows[0]?.delivery_group_key ?? null;
      return group === null ? { fallbackGroup: null } : closeGroupIfDeadIn(trx, group, now);
    });
  }

  async markFailed(id: string, code: string): Promise<void> {
    await sql`UPDATE msg.outbox SET status = 'FAILED', recipient_override_ciphertext = NULL, next_attempt_at = NULL, last_error_code = ${code}
               WHERE id = ${id}::uuid AND status = 'SENDING'`.execute(this.db);
  }

  async requeue(id: string, code: string, nextAttemptAt: Date): Promise<void> {
    await sql`UPDATE msg.outbox SET status = 'QUEUED', next_attempt_at = ${nextAttemptAt}, last_error_code = ${code}
               WHERE id = ${id}::uuid AND status = 'SENDING'`.execute(this.db);
  }

  hardBounce(id: string, now: Date): Promise<HardBounceResult> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const row = await sql<{ id: string; recipient_hmac: string; delivery_group_key: string | null }>`
        SELECT id, recipient_hmac, delivery_group_key FROM msg.outbox WHERE id = ${id}::uuid FOR UPDATE`.execute(
        trx,
      );
      const r = row.rows[0];
      if (r === undefined) return { fallbackGroup: null };
      return applyHardBounceIn(
        trx,
        r.id,
        r.recipient_hmac.trim(),
        r.delivery_group_key,
        now,
        'REJECTED_AT_SEND',
      );
    });
  }

  /** One webhook delivery, applied atomically with its ledger row (dedupe on the Svix id). */
  applyEvent(
    event: Exclude<DeliveryEvent, { kind: 'IGNORED' }>,
    svixId: string,
    recipientHmac: string,
    now: Date,
    hooks: DeliveryHooks,
  ): Promise<ApplyOutcome> {
    class DuplicateEvent extends Error {}
    return runTx(this.db, 'DEFAULT', async (trx): Promise<ApplyOutcome> => {
      // the ledger is append-only (SELECT, INSERT): the row is written ONCE, at the end, with its final type; a concurrent duplicate loses the insert and rolls back
      const seen =
        await sql`SELECT 1 FROM msg.email_webhook_event WHERE provider_event_id = ${svixId}`.execute(trx);
      if (seen.rows.length > 0) return { kind: 'DUPLICATE' };
      const record = async (eventType: string, outboxId: string | null): Promise<void> => {
        const ledger =
          await sql`INSERT INTO msg.email_webhook_event (provider_event_id, outbox_id, event_type, diagnostic_code)
            VALUES (${svixId}, ${outboxId}::uuid, ${eventType}, ${event.diagnostic}) ON CONFLICT (provider_event_id) DO NOTHING RETURNING 1`.execute(
            trx,
          );
        if (ledger.rows.length === 0) throw new DuplicateEvent();
      };
      const found = await sql<{
        id: string;
        applicant_id: string | null;
        delivery_group_key: string | null;
        status: string;
        attempts: number;
      }>`SELECT id, applicant_id, delivery_group_key, status, attempts FROM msg.outbox
          WHERE provider_message_id = ${event.providerMessageId} AND recipient_hmac = ${recipientHmac} FOR UPDATE`.execute(
        trx,
      );
      const row = found.rows[0];
      if (row === undefined) {
        await record('UNKNOWN_MESSAGE', null);
        return { kind: 'UNKNOWN_MESSAGE' };
      }
      await record(event.kind, row.id);
      switch (event.kind) {
        case 'SENT':
        case 'DEFERRED':
          return { kind: 'APPLIED' };
        case 'DELIVERED': {
          await sql`UPDATE msg.outbox SET status = 'DELIVERED', delivered_at = ${now}, recipient_override_ciphertext = NULL, next_attempt_at = NULL
                     WHERE id = ${row.id}::uuid AND status IN ('SENDING','SENT','BOUNCED_SOFT')`.execute(trx);
          const group = row.delivery_group_key;
          if (group === null) return { kind: 'APPLIED' };
          const first = await sql<{ kind: string; order_id: string | null }>`
            UPDATE msg.delivery_group SET status = 'DELIVERED', first_delivered_at = ${now}
             WHERE group_key = ${group} AND status IN ('PENDING','DELIVERY_BOUNCED_PORTAL_FALLBACK')
            RETURNING kind, order_id`.execute(trx);
          const g = first.rows[0];
          if (g?.kind === 'RECEIPT' && g.order_id !== null) {
            const n = await sql<{
              n: string;
            }>`SELECT count(*)::text AS n FROM msg.outbox WHERE delivery_group_key = ${group}`.execute(trx);
            await hooks.receiptDelivered(asTxScope(trx), g.order_id, now, Number(n.rows[0]?.n ?? '1'));
          }
          return { kind: 'APPLIED' };
        }
        case 'BOUNCED_SOFT': {
          const delay = retryDelayMs(Math.max(1, row.attempts));
          if (delay === null)
            await sql`UPDATE msg.outbox SET status = 'FAILED', recipient_override_ciphertext = NULL, next_attempt_at = NULL,
                        last_error_code = 'BOUNCE_RETRIES_EXHAUSTED' WHERE id = ${row.id}::uuid AND status IN ('SENDING','SENT')`.execute(
              trx,
            );
          else
            await sql`UPDATE msg.outbox SET status = 'BOUNCED_SOFT', next_attempt_at = ${new Date(now.getTime() + delay)}
                       WHERE id = ${row.id}::uuid AND status IN ('SENDING','SENT')`.execute(trx);
          return { kind: 'APPLIED' };
        }
        case 'BOUNCED_HARD': {
          const result = await applyHardBounceIn(
            trx,
            row.id,
            recipientHmac,
            row.delivery_group_key,
            now,
            'WEBHOOK',
          );
          return { kind: 'APPLIED', fallbackGroup: result.fallbackGroup };
        }
        case 'COMPLAINT': {
          await sql`UPDATE msg.outbox SET status = 'COMPLAINT', recipient_override_ciphertext = NULL, next_attempt_at = NULL
                     WHERE id = ${row.id}::uuid AND status IN ('SENDING','SENT','DELIVERED')`.execute(trx);
          await sql`INSERT INTO msg.email_suppression (recipient_hmac, reason, provider_event_id)
                    VALUES (${recipientHmac}, 'COMPLAINT', ${svixId}) ON CONFLICT (recipient_hmac) DO NOTHING`.execute(
            trx,
          );
          if (row.applicant_id !== null)
            await withdrawMarketingEmailIn(trx, this.ids.next(), row.applicant_id);
          return { kind: 'APPLIED' };
        }
      }
    }).catch((error: unknown) => {
      if (error instanceof DuplicateEvent) return { kind: 'DUPLICATE' } as const;
      throw error;
    });
  }

  /** The one-click unsubscribe: a withdrawal row (when a grant exists) and the queued marketing rows suppressed, in one transaction. */
  unsubscribeEmail(applicantId: string): Promise<'WITHDRAWN' | 'NO_GRANT'> {
    return runTx(this.db, 'DEFAULT', async (trx) =>
      (await withdrawMarketingEmailIn(trx, this.ids.next(), applicantId)) ? 'WITHDRAWN' : 'NO_GRANT',
    );
  }
}

/**
 * Hard bounce (webhook or a permanent rejection at the provider): row BOUNCED_HARD, address suppressed, and when EVERY row of a critical
 * group is hard-bounced the group falls back to the portal. NON_CRITICAL groups never fall back.
 */
async function applyHardBounceIn(
  trx: Trx,
  outboxId: string,
  recipientHmac: string,
  groupKey: string | null,
  now: Date,
  source: 'WEBHOOK' | 'REJECTED_AT_SEND',
): Promise<HardBounceResult> {
  // a recipient rejected at the provider's door never got a provider message id, so it cannot be BOUNCED_HARD (chk_outbox_provider_id): FAILED + code
  if (source === 'WEBHOOK')
    await sql`UPDATE msg.outbox SET status = 'BOUNCED_HARD', recipient_override_ciphertext = NULL, next_attempt_at = NULL
               WHERE id = ${outboxId}::uuid AND status IN ('SENDING','SENT','BOUNCED_SOFT')`.execute(trx);
  else
    await sql`UPDATE msg.outbox SET status = 'FAILED', last_error_code = 'RECIPIENT_REJECTED', recipient_override_ciphertext = NULL, next_attempt_at = NULL
               WHERE id = ${outboxId}::uuid AND status = 'SENDING'`.execute(trx);
  await sql`INSERT INTO msg.email_suppression (recipient_hmac, reason) VALUES (${recipientHmac}, 'HARD_BOUNCE')
            ON CONFLICT (recipient_hmac) DO NOTHING`.execute(trx);
  return groupKey === null ? { fallbackGroup: null } : closeGroupIfDeadIn(trx, groupKey, now);
}

/**
 * A critical group is DEAD when no row of it can still reach the recipient: every row is hard-bounced, suppressed at send time, or was
 * rejected at the provider's door. Then the portal is the only channel left (DELIVERY_BOUNCED_PORTAL_FALLBACK) and the caller raises the
 * P1. One definition for the webhook bounce, the synchronous rejection and the gate suppression (TC-25 R-1). NON_CRITICAL groups never fall back.
 */
async function closeGroupIfDeadIn(trx: Trx, groupKey: string, now: Date): Promise<HardBounceResult> {
  const live = await sql<{ n: string; total: string }>`
    SELECT count(*) FILTER (WHERE status NOT IN ('BOUNCED_HARD','SUPPRESSED') AND last_error_code IS DISTINCT FROM 'RECIPIENT_REJECTED')::text AS n,
           count(*)::text AS total
      FROM msg.outbox WHERE delivery_group_key = ${groupKey}`.execute(trx);
  if (live.rows[0]?.n !== '0') return { fallbackGroup: null };
  const moved =
    await sql`UPDATE msg.delivery_group SET status = 'DELIVERY_BOUNCED_PORTAL_FALLBACK', all_bounced_at = ${now}
      WHERE group_key = ${groupKey} AND status = 'PENDING' AND kind <> 'NON_CRITICAL' RETURNING 1`.execute(
      trx,
    );
  return moved.rows.length === 1
    ? { fallbackGroup: { groupKey, recipients: Number(live.rows[0]?.total ?? '1') } }
    : { fallbackGroup: null };
}

/**
 * A system-written MARKETING_EMAIL withdrawal records the consent statement being withdrawn: copy key, hash and locale come from the
 * latest row, so the triple is guaranteed consistent (TC-21 A-6). No grant, or already withdrawn: no row. Queued marketing rows of the
 * applicant are suppressed either way (the gate already refuses them at dispatch).
 */
async function withdrawMarketingEmailIn(trx: Trx, id: string, applicantId: string): Promise<boolean> {
  const inserted = await sql`
    INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale)
    SELECT ${id}::uuid, c.applicant_id, c.consent_kind, false, c.copy_key, c.copy_sha256, c.locale
      FROM (SELECT * FROM identity.consent_record WHERE applicant_id = ${applicantId}::uuid AND consent_kind = 'MARKETING_EMAIL'
             ORDER BY created_at DESC, id DESC LIMIT 1) c
     WHERE c.granted RETURNING 1`.execute(trx);
  await sql`UPDATE msg.outbox SET status = 'SUPPRESSED', recipient_override_ciphertext = NULL, next_attempt_at = NULL
             WHERE applicant_id = ${applicantId}::uuid AND purpose = 'MARKETING' AND channel = 'EMAIL' AND status IN ('QUEUED','BOUNCED_SOFT')`.execute(
    trx,
  );
  return inserted.rows.length === 1;
}
