import { asTxScope, runTx, toKysely, type Database, type TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import { MAX_ATTEMPTS, retryDelayMs } from '../domain/backoff.js';
import type { DeliveryEvent } from '../domain/resend-events.js';
import type {
  EnqueueRequest,
  DeadRow,
  DeadRowResult,
  GroupKind,
  Locale,
  OutboxRow,
  OutboxStore,
  PurgeCounts,
  RecipientRole,
  StaleReceiptGroup,
} from '../app/ports.js';
import type { OutboxChannel, Purpose } from '../domain/gate.js';
import type { ApplyOutcome, DeliveryHooks, DeliveryStore } from '../app/webhook-service.js';

type Trx = Transaction<DB>;

interface MatchedRow {
  readonly id: string;
  readonly applicant_id: string | null;
  readonly delivery_group_key: string | null;
  readonly status: string;
  readonly attempts: number;
}

/** The row was not ours to kill (a lease race): nothing died, nothing to report. */
const NOT_DEAD: DeadRowResult = { fallbackGroup: null, deadRow: null };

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
  order_id: string | null;
  application_id: string | null;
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
  orderId: r.order_id,
  applicationId: r.application_id,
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

  /**
   * Rows that are due with no attempt left. The state set is the claim's own (QUEUED / BOUNCED_SOFT / lease-expired SENDING); the claim
   * below also filters on `attempts`, so even a row this transaction raced to cannot be claimed past the CHECK.
   */
  failExhausted(now: Date): Promise<readonly DeadRowResult[]> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const dead = await sql<{ id: string }>`
        UPDATE msg.outbox SET status = 'FAILED', recipient_override_ciphertext = NULL, next_attempt_at = NULL, last_error_code = 'SEND_RETRIES_EXHAUSTED'
         WHERE id IN (SELECT id FROM msg.outbox
                       WHERE status IN ('QUEUED','BOUNCED_SOFT','SENDING') AND next_attempt_at <= ${now} AND attempts >= ${MAX_ATTEMPTS}
                       ORDER BY next_attempt_at, id LIMIT 100 FOR UPDATE SKIP LOCKED)
        RETURNING id`.execute(trx);
      const results: DeadRowResult[] = [];
      for (const row of dead.rows) results.push(await settleDeadRowIn(trx, row.id, 'FAILED', now));
      return results;
    });
  }

  async claimDue(now: Date, limit: number, leaseMs: number): Promise<readonly OutboxRow[]> {
    const lease = new Date(now.getTime() + leaseMs);
    const r = await sql<RawRow>`
      UPDATE msg.outbox o SET status = 'SENDING', attempts = o.attempts + 1, next_attempt_at = ${lease}
       WHERE o.id IN (SELECT id FROM msg.outbox
                       WHERE status IN ('QUEUED','BOUNCED_SOFT','SENDING') AND next_attempt_at <= ${now} AND attempts < ${MAX_ATTEMPTS}
                       ORDER BY next_attempt_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING o.id, o.idempotency_key, o.applicant_id, o.delivery_group_key, o.recipient_role, o.channel, o.purpose, o.recipient_hmac,
                o.recipient_override_ciphertext, o.template_key, o.locale, o.payload_json, o.list_unsubscribe, o.attempts, o.order_id, o.application_id`.execute(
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

  markSuppressed(id: string, reason: string, now: Date): Promise<DeadRowResult> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const moved =
        await sql`UPDATE msg.outbox SET status = 'SUPPRESSED', recipient_override_ciphertext = NULL, next_attempt_at = NULL, last_error_code = ${reason}
                 WHERE id = ${id}::uuid AND status = 'SENDING' RETURNING 1`.execute(trx);
      return moved.rows.length === 0 ? NOT_DEAD : settleDeadRowIn(trx, id, 'SUPPRESSED', now);
    });
  }

  markFailed(id: string, code: string, now: Date): Promise<DeadRowResult> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const moved =
        await sql`UPDATE msg.outbox SET status = 'FAILED', recipient_override_ciphertext = NULL, next_attempt_at = NULL, last_error_code = ${code}
                 WHERE id = ${id}::uuid AND status = 'SENDING' RETURNING 1`.execute(trx);
      return moved.rows.length === 0 ? NOT_DEAD : settleDeadRowIn(trx, id, 'FAILED', now);
    });
  }

  /**
   * U-2: inside the erasure transaction, BEFORE the applicant row (and its rows, ON DELETE CASCADE) goes. A sealed GUARDIAN / PAYER address
   * must never outlive the account: waiting rows die as FAILED / SOURCE_ERASED, a SENT row only loses its sealed address.
   */
  async purgeRecipientsIn(tx: TxScope, applicantId: string, now: Date): Promise<PurgeCounts> {
    const trx = toKysely(tx);
    const failed = await sql<{ id: string; group_key: string | null; kind: GroupKind | null }>`
      WITH purged AS (
        UPDATE msg.outbox SET status = 'FAILED', recipient_override_ciphertext = NULL, next_attempt_at = NULL, last_error_code = 'SOURCE_ERASED'
         WHERE applicant_id = ${applicantId}::uuid AND status IN ('QUEUED','SENDING','BOUNCED_SOFT') RETURNING id, delivery_group_key)
      SELECT p.id, g.group_key, g.kind FROM purged p LEFT JOIN msg.delivery_group g ON g.group_key = p.delivery_group_key`.execute(
      trx,
    );
    await sql`UPDATE msg.outbox SET recipient_override_ciphertext = NULL
               WHERE applicant_id = ${applicantId}::uuid AND recipient_override_ciphertext IS NOT NULL`.execute(
      trx,
    );
    for (const row of failed.rows) await settleDeadRowIn(trx, row.id, 'FAILED', now);
    return {
      rows: failed.rows.length,
      receiptGroups: new Set(failed.rows.filter((r) => r.kind === 'RECEIPT').map((r) => r.group_key)).size,
    };
  }

  async requeue(id: string, code: string, nextAttemptAt: Date): Promise<void> {
    await sql`UPDATE msg.outbox SET status = 'QUEUED', next_attempt_at = ${nextAttemptAt}, last_error_code = ${code}
               WHERE id = ${id}::uuid AND status = 'SENDING'`.execute(this.db);
  }

  hardBounce(id: string, now: Date): Promise<DeadRowResult> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const row = await sql<{ id: string; recipient_hmac: string; delivery_group_key: string | null }>`
        SELECT id, recipient_hmac, delivery_group_key FROM msg.outbox WHERE id = ${id}::uuid FOR UPDATE`.execute(
        trx,
      );
      const r = row.rows[0];
      if (r === undefined) return NOT_DEAD;
      return applyHardBounceIn(trx, r.id, r.recipient_hmac.trim(), now, 'REJECTED_AT_SEND');
    });
  }

  async staleReceiptGroups(now: Date, minAgeS: number): Promise<readonly StaleReceiptGroup[]> {
    const r = await sql<{ group_key: string; order_id: string; age_s: string; handed_over: boolean }>`
      SELECT g.group_key, g.order_id, floor(extract(epoch FROM (${now}::timestamptz - min(o.created_at))))::text AS age_s,
             bool_or(o.status IN ('SENT','DELIVERED','BOUNCED_SOFT')) AS handed_over
        FROM msg.delivery_group g JOIN msg.outbox o ON o.delivery_group_key = g.group_key
       WHERE g.kind = 'RECEIPT' AND g.status = 'PENDING' AND g.order_id IS NOT NULL
       GROUP BY g.group_key, g.order_id
      HAVING min(o.created_at) < ${now}::timestamptz - make_interval(secs => ${minAgeS})
       ORDER BY min(o.created_at), g.group_key`.execute(this.db);
    return r.rows.map((row) => ({
      groupKey: row.group_key,
      orderId: row.order_id,
      ageS: Number(row.age_s),
      handedOver: row.handed_over,
    }));
  }

  /**
   * An event for a message the outbox cannot match YET: the provider may have accepted a send whose answer was lost (or whose provider id is
   * not yet written), so a row of this recipient is still in flight: attempted at least once, no provider id, not terminal. Such an event
   * must be retried, never ledgered as terminal (M-A1 H-1, M-1). There is no lease condition: the row leaves the predicate only as SENT
   * (id written) or FAILED, which bounds it by the row's own lifetime (the backoff ends before the provider's own retries do). Protected so
   * the regression controls can reinstate the old behaviour or interleave a commit.
   */
  protected async sendInFlight(trx: Trx, recipientHmac: string): Promise<boolean> {
    const r = await sql`SELECT 1 FROM msg.outbox
       WHERE recipient_hmac = ${recipientHmac} AND provider_message_id IS NULL AND attempts >= 1 AND status IN ('SENDING','QUEUED')
       LIMIT 1`.execute(trx);
    return r.rows.length > 0;
  }

  /** Test seam: runs between the provider-id lookup and the in-flight check (where a concurrent `markSent` can commit). */
  protected afterUnmatchedLookup(): Promise<void> {
    return Promise.resolve();
  }

  protected async lookupByProviderId(
    trx: Trx,
    providerMessageId: string,
    recipientHmac: string,
  ): Promise<MatchedRow | null> {
    const found =
      await sql<MatchedRow>`SELECT id, applicant_id, delivery_group_key, status, attempts FROM msg.outbox
          WHERE provider_message_id = ${providerMessageId} AND recipient_hmac = ${recipientHmac} FOR UPDATE`.execute(
        trx,
      );
    return found.rows[0] ?? null;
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
      let row = await this.lookupByProviderId(trx, event.providerMessageId, recipientHmac);
      if (row === null) {
        await this.afterUnmatchedLookup();
        // nothing is ledgered: the retry carries the same Svix id and must be applied, not deduped
        if (await this.sendInFlight(trx, recipientHmac)) return { kind: 'RETRY_LATER' };
        // READ COMMITTED: a `markSent` may have committed between the lookup and the check above (the row left the in-flight set by gaining
        // its id), so the lookup runs ONCE more before the event is declared unknown
        row = await this.lookupByProviderId(trx, event.providerMessageId, recipientHmac);
        if (row === null) {
          await record('UNKNOWN_MESSAGE', null);
          return { kind: 'UNKNOWN_MESSAGE' };
        }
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
            // the proof's recipient count is the recipients the receipt can still reach (or reached): dead rows never got it
            const n = await sql<{ n: string }>`SELECT count(*)::text AS n FROM msg.outbox
               WHERE delivery_group_key = ${group} AND status NOT IN ('BOUNCED_HARD','SUPPRESSED','FAILED')`.execute(
              trx,
            );
            await hooks.receiptDelivered(asTxScope(trx), g.order_id, now, Number(n.rows[0]?.n ?? '1'));
            // a sibling that died BEFORE this first delivery never got the receipt: surfaced now (the later ones are surfaced by their own death)
            const dead = await sql<{ recipient_role: RecipientRole }>`
              SELECT recipient_role FROM msg.outbox WHERE delivery_group_key = ${group} AND id <> ${row.id}::uuid
                 AND (status IN ('BOUNCED_HARD','SUPPRESSED','FAILED')) ORDER BY recipient_role`.execute(trx);
            return {
              kind: 'APPLIED',
              undelivered: { orderId: g.order_id, roles: dead.rows.map((d) => d.recipient_role) },
            };
          }
          return { kind: 'APPLIED' };
        }
        case 'BOUNCED_SOFT': {
          const delay = retryDelayMs(Math.max(1, row.attempts));
          if (delay === null) {
            await sql`UPDATE msg.outbox SET status = 'FAILED', recipient_override_ciphertext = NULL, next_attempt_at = NULL,
                        last_error_code = 'BOUNCE_RETRIES_EXHAUSTED' WHERE id = ${row.id}::uuid AND status IN ('SENDING','SENT')`.execute(
              trx,
            );
            return { kind: 'APPLIED', dead: await settleDeadRowIn(trx, row.id, 'FAILED', now) };
          }
          await sql`UPDATE msg.outbox SET status = 'BOUNCED_SOFT', next_attempt_at = ${new Date(now.getTime() + delay)}
                       WHERE id = ${row.id}::uuid AND status IN ('SENDING','SENT')`.execute(trx);
          return { kind: 'APPLIED' };
        }
        case 'BOUNCED_HARD': {
          return {
            kind: 'APPLIED',
            dead: await applyHardBounceIn(trx, row.id, recipientHmac, now, 'WEBHOOK'),
          };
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
  now: Date,
  source: 'WEBHOOK' | 'REJECTED_AT_SEND',
): Promise<DeadRowResult> {
  // a recipient rejected at the provider's door never got a provider message id, so it cannot be BOUNCED_HARD (chk_outbox_provider_id): FAILED + code
  const moved =
    source === 'WEBHOOK'
      ? await sql`UPDATE msg.outbox SET status = 'BOUNCED_HARD', recipient_override_ciphertext = NULL, next_attempt_at = NULL
                   WHERE id = ${outboxId}::uuid AND status IN ('SENDING','SENT','BOUNCED_SOFT') RETURNING 1`.execute(
          trx,
        )
      : await sql`UPDATE msg.outbox SET status = 'FAILED', last_error_code = 'RECIPIENT_REJECTED', recipient_override_ciphertext = NULL, next_attempt_at = NULL
                   WHERE id = ${outboxId}::uuid AND status = 'SENDING' RETURNING 1`.execute(trx);
  // the address is bad either way, so it is suppressed; but a row that did not die (a bounce after its DELIVERED, a lease race) is nothing to report
  await sql`INSERT INTO msg.email_suppression (recipient_hmac, reason) VALUES (${recipientHmac}, 'HARD_BOUNCE')
            ON CONFLICT (recipient_hmac) DO NOTHING`.execute(trx);
  return moved.rows.length === 0 ? NOT_DEAD : settleDeadRowIn(trx, outboxId, 'BOUNCED', now);
}

/**
 * A critical group is DEAD when no row of it can still reach the recipient: every row is hard-bounced, suppressed at send time, FAILED
 * (unrenderable, source erased, retries exhausted, provider conflict) or was rejected at the provider's door (TC-26 section 1). Then the portal is the only channel left (DELIVERY_BOUNCED_PORTAL_FALLBACK) and the caller raises the
 * P1. One definition for the webhook bounce, the synchronous rejection and the gate suppression (TC-25 R-1). NON_CRITICAL groups never fall back.
 */
async function closeGroupIfDeadIn(
  trx: Trx,
  groupKey: string,
  now: Date,
): Promise<DeadRowResult['fallbackGroup']> {
  const live = await sql<{ n: string; total: string }>`
    SELECT count(*) FILTER (WHERE status NOT IN ('BOUNCED_HARD','SUPPRESSED','FAILED') AND last_error_code IS DISTINCT FROM 'RECIPIENT_REJECTED')::text AS n,
           count(*)::text AS total
      FROM msg.outbox WHERE delivery_group_key = ${groupKey}`.execute(trx);
  if (live.rows[0]?.n !== '0') return null;
  const moved =
    await sql`UPDATE msg.delivery_group SET status = 'DELIVERY_BOUNCED_PORTAL_FALLBACK', all_bounced_at = ${now}
      WHERE group_key = ${groupKey} AND status = 'PENDING' AND kind <> 'NON_CRITICAL' RETURNING 1`.execute(
      trx,
    );
  return moved.rows.length === 1 ? { groupKey, recipients: Number(live.rows[0]?.total ?? '1') } : null;
}

/** A row just turned terminal: describe it and close its group when it was the last live row (the one place that does both). */
async function settleDeadRowIn(
  trx: Trx,
  outboxId: string,
  cause: DeadRow['cause'],
  now: Date,
): Promise<DeadRowResult> {
  const r = await sql<{
    recipient_role: RecipientRole;
    template_key: string;
    order_id: string | null;
    delivery_group_key: string | null;
    kind: GroupKind | null;
    group_status: string | null;
  }>`SELECT o.recipient_role, o.template_key, o.order_id, o.delivery_group_key, g.kind, g.status AS group_status
       FROM msg.outbox o LEFT JOIN msg.delivery_group g ON g.group_key = o.delivery_group_key
      WHERE o.id = ${outboxId}::uuid`.execute(trx);
  const row = r.rows[0];
  if (row === undefined) return NOT_DEAD;
  const fallbackGroup =
    row.delivery_group_key === null ? null : await closeGroupIfDeadIn(trx, row.delivery_group_key, now);
  return {
    fallbackGroup,
    deadRow: {
      outboxId,
      cause,
      role: row.recipient_role,
      templateKey: row.template_key,
      orderId: row.order_id,
      groupKind: row.kind,
      groupDelivered: row.group_status === 'DELIVERED',
    },
  };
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
