import type { DocumentMime } from '@prometheus/contracts';
import { runTx, type Database, type DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import {
  CLOSED_STATUSES,
  FINAL_OUTCOMES,
  cancelTimersForTargetsIn,
  isSlotGroupFrozenIn,
  reevaluateWaiversAfterDocumentLossIn,
  retentionPurgeAfter,
  scheduleTimersIn,
  undecidedPurgeAfter,
} from '../../apps/index.js';
import {
  KyselySweepWatermark,
  SWEEP_KEYS,
  SweepNoProgressError,
  type SweepCursor,
  type SweepWatermarkPort,
} from '../../ops/index.js';
import { appendHealthUploadConsentIn } from '../../identity/index.js';
import { PRIOR_DEGREE_DIPLOMA_CODES } from '../../requirements/index.js';
import { PURGE_TIMER_KINDS, purgeTimersOf } from '../domain/purge-timers.js';
import type { ConfirmResult, DocumentRow, DocumentStore } from '../app/document-service.js';

/** Upload slots, confirms and reads of `vault.document` over `app_core`; every query is scoped to the caller's applicant id. */
export class KyselyDocumentStore implements DocumentStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    /** The persisted watermark of the recompute sweep (carry C-1); the composition passes the one its stale-success guard also reads. */
    private readonly watermarks: SweepWatermarkPort = new KyselySweepWatermark(db),
    private readonly options: { readonly recomputeMaxBatches?: number } = {},
  ) {}

  async createUpload(args: {
    readonly id: string;
    readonly applicantId: string;
    readonly slotGroupId: string;
    readonly mime: DocumentMime;
    readonly sizeBytes: number;
    readonly art9Consent?: { readonly copyKey: string; readonly copySha256: string; readonly locale: string };
  }): Promise<{ readonly documentType: string; readonly quarantineKey: string } | undefined> {
    const slot = await this.db
      .selectFrom('apps.slot_group')
      .select('requirement_code')
      .where('id', '=', args.slotGroupId)
      .where('applicant_id', '=', args.applicantId)
      .executeTakeFirst();
    if (slot === undefined) return undefined;
    const quarantineKey = `doc/${args.id}/q`;
    // the consent row and the document row commit together: a document of a health slot never exists without its evidence
    await runTx(this.db, 'DEFAULT', async (trx) => {
      await trx
        .insertInto('vault.document')
        .values({
          id: args.id,
          applicant_id: args.applicantId,
          slot_group_id: args.slotGroupId,
          document_type: slot.requirement_code,
          quarantine_blob: quarantineKey,
          size_bytes: args.sizeBytes.toString(),
          mime: args.mime,
        })
        .execute();
      if (args.art9Consent !== undefined) {
        await appendHealthUploadConsentIn(trx, () => this.ids.next(), {
          applicantId: args.applicantId,
          documentId: args.id,
          slotGroupId: args.slotGroupId,
          copyKey: args.art9Consent.copyKey,
          copySha256: args.art9Consent.copySha256,
          locale: args.art9Consent.locale,
        });
      }
    });
    return { documentType: slot.requirement_code, quarantineKey };
  }

  async find(applicantId: string, documentId: string): Promise<DocumentRow | undefined> {
    const d = await this.db
      .selectFrom('vault.document')
      .select([
        'id',
        'applicant_id',
        'slot_group_id',
        'document_type',
        'validation_status',
        'mime',
        'size_bytes',
        'quarantine_blob',
        'clean_blob',
        'sha256',
        'out_sha256',
        'pades_present',
        'report_json',
      ])
      .where('id', '=', documentId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (d === undefined) return undefined;
    const report: unknown = d.report_json;
    const codes =
      typeof report === 'object' &&
      report !== null &&
      'reason_codes' in report &&
      Array.isArray(report.reason_codes)
        ? report.reason_codes.filter((x): x is string => typeof x === 'string')
        : [];
    return {
      id: d.id,
      applicantId: d.applicant_id,
      slotGroupId: d.slot_group_id,
      documentType: d.document_type,
      status: d.validation_status,
      mime: d.mime as DocumentMime,
      sizeBytes: Number(d.size_bytes),
      quarantineKey: d.quarantine_blob,
      cleanKey: d.clean_blob,
      sha256: d.sha256,
      outSha256: d.out_sha256,
      padesPresent: d.pades_present,
      reasonCodes: codes,
    };
  }

  async isSlotFrozen(applicantId: string, slotGroupId: string): Promise<boolean | undefined> {
    const own = await this.db
      .selectFrom('apps.slot_group')
      .select('id')
      .where('id', '=', slotGroupId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    return own === undefined ? undefined : isSlotGroupFrozenIn(this.db, slotGroupId);
  }

  async slotProfile(
    applicantId: string,
    slotGroupId: string,
  ): Promise<{ readonly requirementCode: string; readonly phases: readonly string[] } | undefined> {
    const slot = await this.db
      .selectFrom('apps.slot_group')
      .select('requirement_code')
      .where('id', '=', slotGroupId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (slot === undefined) return undefined;
    const items = await this.db
      .selectFrom('apps.checklist_item')
      .select('phase')
      .where('slot_group_id', '=', slotGroupId)
      .execute();
    return { requirementCode: slot.requirement_code, phases: items.map((i) => i.phase) };
  }

  confirm(applicantId: string, documentId: string, sha256: string): Promise<ConfirmResult> {
    return runTx(this.db, 'DEFAULT', async (trx): Promise<ConfirmResult> => {
      const d = await trx
        .selectFrom('vault.document')
        .select(['validation_status', 'sha256'])
        .where('id', '=', documentId)
        .where('applicant_id', '=', applicantId)
        .forUpdate()
        .executeTakeFirst();
      if (d === undefined) return 'NOT_FOUND';
      if (d.validation_status !== 'PENDING' && d.validation_status !== 'VALIDATING') return 'WRONG_STATUS';
      if (d.sha256 !== null) return d.sha256 === sha256 ? 'OK' : 'HASH_CONFLICT';
      await trx
        .updateTable('vault.document')
        .set({ sha256, updated_at: sql`now()` })
        .where('id', '=', documentId)
        .execute();
      return 'OK';
    });
  }

  /** WF-21: confirmed documents whose workflow never started (the process died between the confirm and the start). */
  async unstarted(olderThan: Date, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('vault.document')
      .select('id')
      .where('validation_status', '=', 'PENDING')
      .where('sha256', 'is not', null)
      .where('updated_at', '<', olderThan)
      .orderBy('id')
      .limit(limit)
      .execute();
    return rows.map((r) => r.id);
  }

  /** WF-21: documents that sit in VALIDATING and have not moved since `olderThan` (their run may have died without a verdict). */
  async stuckValidating(olderThan: Date, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('vault.document')
      .select('id')
      .where('validation_status', '=', 'VALIDATING')
      .where('updated_at', '<', olderThan)
      .orderBy('updated_at')
      .limit(limit)
      .execute();
    return rows.map((r) => r.id);
  }

  /** WF-21: VALIDATED documents whose effects never completed and that have not moved since `olderThan` (the run ended in ERROR between the two). */
  async stuckEffects(olderThan: Date, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('vault.document')
      .select('id')
      .where('validation_status', '=', 'VALIDATED')
      .where('effects_done_at', 'is', null)
      .where('updated_at', '<', olderThan)
      .orderBy('updated_at')
      .limit(limit)
      .execute();
    return rows.map((r) => r.id);
  }

  /** Uploads the applicant has opened and not confirmed yet (the open-upload cap of reviewer M-4). */
  async countOpenUploads(applicantId: string): Promise<number> {
    const r = await this.db
      .selectFrom('vault.document')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('applicant_id', '=', applicantId)
      .where('validation_status', '=', 'PENDING')
      .where('sha256', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /**
   * WF-21: an upload slot that was never confirmed within `olderThan` is deleted; the document trigger enqueues its quarantine
   * object for erasure in the same transaction (H5), so an abandoned presigned PUT leaves neither a row nor an object behind.
   */
  async deleteUnconfirmed(olderThan: Date, limit: number): Promise<number> {
    const r = await sql<{ id: string }>`
      DELETE FROM vault.document
       WHERE id IN (SELECT id FROM vault.document
                     WHERE validation_status = 'PENDING' AND sha256 IS NULL AND created_at < ${olderThan}
                     ORDER BY created_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
   RETURNING id`.execute(this.db);
    return r.rows.length;
  }

  /**
   * WF-21 (the ONLY writer of `purge_after`, TC-14 MEDIUM-2): for every applicant whose active applications all have a final answer
   * and whose documents carry no clock yet, sets `purge_after` to the date `retentionPurgeAfter` implies. A clock that already exists
   * is moved only by {@link recomputeClocks}. Reads `apps.application` without locks and writes only vault rows, so it can never close a
   * lock cycle with Stage 6 `decide`.
   */
  async startRetentionClocks(limit: number): Promise<number> {
    // the finality test is in the selection (TC-16 MEDIUM-3): an applicant with a pending application never occupies a slot of the batch,
    // so a large backlog of non-final applicants cannot starve the final ones. Ordered, so a batch always makes progress.
    const closed = [...CLOSED_STATUSES];
    const final = [...FINAL_OUTCOMES];
    const applicants = await sql<{ applicant_id: string }>`
      SELECT a.applicant_id
        FROM apps.application a
       WHERE EXISTS (SELECT 1 FROM vault.document d WHERE d.applicant_id = a.applicant_id AND d.purge_after IS NULL)
       GROUP BY a.applicant_id
      HAVING bool_and(a.status = ANY(${closed}::text[])
                      OR (a.status = 'DECISION_RECEIVED' AND a.decision_outcome = ANY(${final}::text[]) AND a.decided_at IS NOT NULL))
         AND bool_or(NOT (a.status = ANY(${closed}::text[]))
                     OR (a.status = 'HANDED_OVER' AND a.decision_outcome = ANY(${final}::text[]) AND a.decided_at IS NOT NULL))
       ORDER BY a.applicant_id
       LIMIT ${limit}`.execute(this.db);
    let started = 0;
    for (const { applicant_id: applicantId } of applicants.rows) {
      const apps = await this.db
        .selectFrom('apps.application')
        .select(['status', 'decision_outcome', 'decided_at'])
        .where('applicant_id', '=', applicantId)
        .execute();
      const purgeAfter = retentionPurgeAfter(
        apps.map((r) => ({ status: r.status, decisionOutcome: r.decision_outcome, decidedAt: r.decided_at })),
      );
      if (purgeAfter === null) continue;
      started += await runTx(this.db, 'DEFAULT', (trx) =>
        this.setClockIn(trx, sql`d.applicant_id = ${applicantId}::uuid`, purgeAfter, 'FILL'),
      );
    }
    return started;
  }

  /**
   * WF-21 RECOMPUTE of existing clocks (architect M-A3b C1 carry: the fill-only sweeps never moved a clock an application change made wrong,
   * e.g. an application abandoned at window + 270 d that is closed later: `closed_at + 90 d`). A PASS walks the applicants that have a document with a
   * clock and an application whose `updated_at` is at or after the PERSISTED watermark (`ops.sweep_watermark`, carry C-1), oldest change first with a
   * keyset on (change time, applicant id). One run walks at most `recomputeMaxBatches` batches of `limit` (default {@link RECOMPUTE_MAX_BATCHES}); a run
   * that does not reach the end stores the keyset CURSOR and the pass start (the watermark stays), and the next run resumes from that cursor. A run that
   * reaches the end completes the pass: the watermark moves to the PASS start minus a safety margin (a row of a transaction that commits later stays
   * inside the next pass). Every instant is the database's TEXT form (reviewer M-4: a JS `Date` truncates the microseconds of `updated_at`, and a cursor
   * truncated that way re-admitted the same tie group of rows on every batch). Recomputes the decided clock, else each document's undecided one, and moves
   * a clock that reads differently (its purge timers are cancelled and re-armed under the new epoch). An applicant with a handed-over application is
   * never moved (Stage 8 preserves the clock). Returns how many documents moved, the applicants walked, and whether the run completed a pass (the tick
   * log: a sweep that never catches up is a backlog).
   */
  async recomputeClocks(
    limit: number,
    now: Date,
  ): Promise<{ readonly moved: number; readonly batch: number; readonly wrapped: boolean }> {
    const runId = this.ids.next();
    const startedAtText =
      (await sql<{ t: string }>`SELECT now()::text AS t`.execute(this.db)).rows[0]?.t ?? now.toISOString();
    const state = await this.watermarks.read(SWEEP_KEYS.VAULT_RETENTION_RECOMPUTE);
    const passStartedAtText = state.passStartedAtText ?? startedAtText;
    const since = state.watermarkAtText;
    let cursor: SweepCursor | undefined = state.cursor;
    let walked = 0;
    let moved = 0;
    let reachedEnd = false;
    const maxBatches = this.options.recomputeMaxBatches ?? RECOMPUTE_MAX_BATCHES;
    for (let batchNo = 0; batchNo < maxBatches && !reachedEnd; batchNo += 1) {
      const batch = await sql<{ applicant_id: string; changed_at: string }>`
        SELECT a.applicant_id, max(a.updated_at)::text AS changed_at
          FROM apps.application a
         WHERE a.updated_at >= ${since}::timestamptz
           AND EXISTS (SELECT 1 FROM vault.document d WHERE d.applicant_id = a.applicant_id AND d.purge_after IS NOT NULL)
         GROUP BY a.applicant_id
        HAVING ${cursor === undefined ? sql`TRUE` : sql`(max(a.updated_at), a.applicant_id) > (${cursor.atText}::timestamptz, ${cursor.applicantId}::uuid)`}
         ORDER BY max(a.updated_at), a.applicant_id
         LIMIT ${limit}`.execute(this.db);
      const last = batch.rows[batch.rows.length - 1];
      reachedEnd = batch.rows.length < limit || last === undefined;
      if (last !== undefined) cursor = { atText: last.changed_at, applicantId: last.applicant_id };
      walked += batch.rows.length;
      for (const { applicant_id: applicantId } of batch.rows) {
        const apps = await this.db
          .selectFrom('apps.application')
          .select(['status', 'decision_outcome', 'decided_at', 'closed_at', 'official_deadline_at'])
          .where('applicant_id', '=', applicantId)
          .execute();
        const decided = retentionPurgeAfter(
          apps.map((r) => ({
            status: r.status,
            decisionOutcome: r.decision_outcome,
            decidedAt: r.decided_at,
          })),
        );
        const undecidedFacts = apps.map((r) => ({
          status: r.status,
          closedAt: r.closed_at,
          officialDeadlineAt: r.official_deadline_at,
        }));
        const docs = await this.db
          .selectFrom('vault.document')
          .select(['id', 'created_at'])
          .where('applicant_id', '=', applicantId)
          .where('purge_after', 'is not', null)
          .execute();
        for (const doc of docs) {
          const target = decided ?? undecidedPurgeAfter(undecidedFacts, doc.created_at, now);
          if (target === null) continue;
          moved += await runTx(this.db, 'DEFAULT', (trx) =>
            this.setClockIn(trx, sql`d.id = ${doc.id}::uuid`, target, 'MOVE'),
          );
        }
      }
    }
    if (reachedEnd) {
      await this.watermarks.completePass(SWEEP_KEYS.VAULT_RETENTION_RECOMPUTE, { passStartedAtText, runId });
    } else if (
      cursor !== undefined &&
      (cursor.atText !== state.cursor?.atText || cursor.applicantId !== state.cursor.applicantId)
    ) {
      await this.watermarks.savePartial(SWEEP_KEYS.VAULT_RETENTION_RECOMPUTE, {
        cursor,
        passStartedAtText,
        runId,
      });
    } else {
      throw new SweepNoProgressError(SWEEP_KEYS.VAULT_RETENTION_RECOMPUTE); // the batch cap was hit without a row: nothing to resume from
    }
    return { moved, batch: walked, wrapped: reachedEnd };
  }

  /**
   * Sets the clock of the documents `which` selects (SQL alias `d`) to `purgeAfter`. `FILL`: only a document with no clock gets one. `MOVE`:
   * a document whose clock differs is moved too (its pending purge timers are cancelled and the new pair is armed under the new epoch),
   * unless the applicant has a handed-over application (the preserved clock stays). Returns how many documents changed.
   */
  private async setClockIn(
    trx: Transaction<DB>,
    which: RawBuilder<unknown>,
    purgeAfter: Date,
    mode: 'FILL' | 'MOVE',
  ): Promise<number> {
    const move =
      mode === 'FILL'
        ? sql`FALSE`
        : sql`(d.purge_after <> ${purgeAfter}
               AND NOT EXISTS (SELECT 1 FROM apps.application h WHERE h.applicant_id = d.applicant_id AND h.status = 'HANDED_OVER'))`;
    const set = await sql<{ id: string }>`
      UPDATE vault.document d SET purge_after = ${purgeAfter}, updated_at = now()
       WHERE ${which} AND (d.purge_after IS NULL OR ${move})
   RETURNING d.id`.execute(trx);
    const ids = set.rows.map((r) => r.id);
    await cancelTimersForTargetsIn(trx, ids, PURGE_TIMER_KINDS);
    await armPurgeTimersIn(trx, this.ids, ids);
    return ids.length;
  }

  /**
   * The reverse pass (TC-16 MEDIUM-3, TC-17 M-3): a clock is cleared again when the applicant has since got an active application
   * without a final answer (a new purchase, a swap) and the documents are not yet purged (blobs or text still present) - an expired
   * clock included, so the backstop (which runs after this pass) can never drop the documents of a live application. A purge deletes the
   * row (TC-20 H-01); the proof is the fired `VAULT_PURGE_DUE` timer and the `VAULT_PURGED` log line, not a surviving verdict row.
   */
  async clearStaleRetentionClocks(limit: number): Promise<number> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      // an ABANDONED application (window close + 270 d passed, never answered) no longer protects the clock: see `liveApplicationExists`
      const r = await sql<{ id: string }>`
        UPDATE vault.document
           SET purge_after = NULL, updated_at = now()
         WHERE id IN (SELECT d.id FROM vault.document d
                       WHERE d.purge_after IS NOT NULL
                         AND (d.clean_blob IS NOT NULL OR d.preview_blob IS NOT NULL OR d.extracted_text IS NOT NULL)
                         AND ${liveApplicationExists()}
                       ORDER BY d.id LIMIT ${limit} FOR UPDATE OF d SKIP LOCKED)
     RETURNING id`.execute(trx);
      await cancelTimersForTargetsIn(
        trx,
        r.rows.map((x) => x.id),
        PURGE_TIMER_KINDS,
      );
      return r.rows.length;
    });
  }

  /**
   * WF-21 (MA3 F-17): the clocks of an applicant with NO decision (`undecidedPurgeAfter`): `last_closed_at + 90 d` when every application closed
   * unanswered, `GREATEST(window close + 270 d, document.created_at + 365 d)` when every open one is abandoned. Sets only documents that carry
   * no clock ({@link recomputeClocks} moves an existing one); a decided or handed-over applicant is never selected (their clocks are the
   * decided clock and the preserved one).
   */
  async startUndecidedClocks(limit: number, now: Date): Promise<number> {
    const closed = [...CLOSED_STATUSES];
    const applicants = await sql<{ applicant_id: string }>`
      SELECT a.applicant_id
        FROM apps.application a
       WHERE EXISTS (SELECT 1 FROM vault.document d WHERE d.applicant_id = a.applicant_id AND d.purge_after IS NULL)
       GROUP BY a.applicant_id
      HAVING bool_and(a.status = ANY(${closed}::text[])
                      OR (a.status NOT IN ('DECISION_RECEIVED','HANDED_OVER') AND a.official_deadline_at IS NOT NULL
                          AND a.official_deadline_at + interval '270 days' <= ${now}))
         AND NOT bool_or(a.status IN ('DECISION_RECEIVED','HANDED_OVER'))
       ORDER BY a.applicant_id
       LIMIT ${limit}`.execute(this.db);
    let started = 0;
    for (const { applicant_id: applicantId } of applicants.rows) {
      const apps = await this.db
        .selectFrom('apps.application')
        .select(['status', 'closed_at', 'official_deadline_at'])
        .where('applicant_id', '=', applicantId)
        .execute();
      const facts = apps.map((r) => ({
        status: r.status,
        closedAt: r.closed_at,
        officialDeadlineAt: r.official_deadline_at,
      }));
      const docs = await this.db
        .selectFrom('vault.document')
        .select(['id', 'created_at'])
        .where('applicant_id', '=', applicantId)
        .where('purge_after', 'is', null)
        .execute();
      for (const doc of docs) {
        const purgeAfter = undecidedPurgeAfter(facts, doc.created_at, now);
        if (purgeAfter === null) continue;
        started += await runTx(this.db, 'DEFAULT', (trx) =>
          this.setClockIn(trx, sql`d.id = ${doc.id}::uuid`, purgeAfter, 'FILL'),
        );
      }
    }
    return started;
  }

  /**
   * `VAULT_PURGE_DUE` (CAS): hard-purges ONE document whose clock still reads the epoch the timer was armed for. A clock that moved (or was
   * cleared by a new application) makes the fire stale: 0 rows, never a deletion. The row delete enqueues its blobs for erasure (H5 trigger).
   */
  async purgeDue(documentId: string, purgeAfterEpoch: number): Promise<'PURGED' | 'STALE'> {
    const gone = await runTx(this.db, 'DEFAULT', async (trx) => {
      const r = await sql<PurgedDocument>`
        WITH gone AS (
          DELETE FROM vault.document d
           WHERE d.id = ${documentId}::uuid AND d.purge_after IS NOT NULL AND d.purge_after = to_timestamp(${purgeAfterEpoch})
             AND d.purge_after <= now()
             AND NOT ${liveApplicationExists()}
       RETURNING d.id, d.applicant_id, d.document_type)
        ${dropExports()}
        SELECT id, applicant_id, document_type FROM gone`.execute(trx);
      await revisitWaiversOfIn(trx, r.rows);
      return r.rows;
    });
    return gone.length === 1 ? 'PURGED' : 'STALE';
  }

  /** `VAULT_PURGE_WARNING_7D`: the applicant of a document whose clock still reads the armed epoch (`undefined`: stale or gone). */
  async purgeWarningTarget(
    documentId: string,
    purgeAfterEpoch: number,
  ): Promise<{ readonly applicantId: string; readonly purgeAfter: Date } | undefined> {
    const d = await this.db
      .selectFrom('vault.document')
      .select(['applicant_id', 'purge_after'])
      .where('id', '=', documentId)
      .where(sql<boolean>`purge_after = to_timestamp(${purgeAfterEpoch})`)
      .executeTakeFirst();
    return d === undefined || d.purge_after === null
      ? undefined
      : { applicantId: d.applicant_id, purgeAfter: d.purge_after };
  }

  /**
   * WF-21 retention backstop (architect ruling 6): deletes the rows whose clock expired more than an hour ago and whose `VAULT_PURGE_DUE`
   * timer did not (cancelled, dead-lettered, lost). The hour lets the timer win the race on a healthy system. Runs after
   * `clearStaleRetentionClocks`, so a live application's documents are never selected; the row delete enqueues its blobs (H5 trigger).
   * Returns the deleted ids so the caller can log them (`VAULT_PURGED`).
   */
  async purgeOverdue(limit: number): Promise<readonly string[]> {
    const rows = await runTx(this.db, 'DEFAULT', async (trx) => {
      const r = await sql<PurgedDocument>`
        WITH gone AS (
          DELETE FROM vault.document
           WHERE id IN (SELECT d.id FROM vault.document d
                         WHERE d.purge_after IS NOT NULL AND d.purge_after <= now() - interval '1 hour'
                           AND NOT ${liveApplicationExists()}
                         ORDER BY d.purge_after, d.id LIMIT ${limit} FOR UPDATE OF d SKIP LOCKED)
       RETURNING id, applicant_id, document_type)
        ${dropExports()}
        SELECT id, applicant_id, document_type FROM gone`.execute(trx);
      await revisitWaiversOfIn(trx, r.rows);
      return r.rows;
    });
    return rows.map((x) => x.id);
  }
}

/**
 * A purge ends the applicant's Stage 8 archives in the SAME statement (F-16): an export is built from documents, so it never outlives a
 * purge of one of them even when a retention clock moved earlier after the export was made (the export row's `AFTER DELETE` trigger enqueues
 * its object for erasure). Continues a `WITH gone AS (... RETURNING id, applicant_id)` clause.
 */
function dropExports() {
  return sql`, dropped AS (DELETE FROM vault.handover_export e WHERE e.applicant_id IN (SELECT applicant_id FROM gone) RETURNING e.id)`;
}

interface PurgedDocument {
  readonly id: string;
  readonly applicant_id: string;
  readonly document_type: string;
}

/**
 * Carry C-3: a purged prior-degree diploma may have been the basis of a system translation waiver. In the SAME transaction as the purge, the
 * applicant's pre-submission applications have their waiver re-evaluated (and readiness recomputed); the vault only says WHICH applicants lost
 * such a document, the apps module owns the rule and the locks.
 */
async function revisitWaiversOfIn(trx: Transaction<DB>, purged: readonly PurgedDocument[]): Promise<void> {
  const applicants = [
    ...new Set(
      purged
        .filter((d) => (PRIOR_DEGREE_DIPLOMA_CODES as readonly string[]).includes(d.document_type))
        .map((d) => d.applicant_id),
    ),
  ].sort();
  await reevaluateWaiversAfterDocumentLossIn(trx, applicants);
}

/** One recompute run walks at most this many batches by default (a backlog is worked off over several runs; the row remembers the cursor where it stopped). */
const RECOMPUTE_MAX_BATCHES = 10;

/**
 * The applicant of document `d` (the SQL alias in scope) has an active application without a final answer: a new purchase or swap since the
 * clock started. An ABANDONED one (window close + 270 d passed, never answered) does not count. One predicate for the clear pass and for BOTH
 * deletes (`purgeDue`, `purgeOverdue`), so a clock cleared-then-expired race between the passes can never drop a live application's documents.
 */
function liveApplicationExists() {
  const closed = [...CLOSED_STATUSES];
  const final = [...FINAL_OUTCOMES];
  return sql`EXISTS (SELECT 1 FROM apps.application a
                      WHERE a.applicant_id = d.applicant_id AND NOT (a.status = ANY(${closed}::text[]))
                        AND NOT (a.status = 'DECISION_RECEIVED' AND a.decision_outcome = ANY(${final}::text[])
                                 AND a.decided_at IS NOT NULL)
                        AND NOT (a.status <> 'DECISION_RECEIVED' AND a.status <> 'HANDED_OVER'
                                 AND a.official_deadline_at IS NOT NULL
                                 AND a.official_deadline_at + interval '270 days' <= now()))`;
}

/** Arms the warning and the DUE timer of every document that carries a clock; a dead row of the same epoch is resurrected (a cleared clock that recomputes to the same second). */
async function armPurgeTimersIn(
  trx: Transaction<DB>,
  ids: IdGen,
  documentIds: readonly string[],
): Promise<void> {
  if (documentIds.length === 0) return;
  const docs = await trx
    .selectFrom('vault.document')
    .select(['id', 'purge_after'])
    .where('id', 'in', [...documentIds])
    .where('purge_after', 'is not', null)
    .execute();
  const timers = docs.flatMap((d) => (d.purge_after === null ? [] : purgeTimersOf(d.id, d.purge_after)));
  await scheduleTimersIn(trx, ids, timers, { resurrect: true });
}
