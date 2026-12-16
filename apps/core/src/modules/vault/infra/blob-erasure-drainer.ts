import type { Database } from '@prometheus/db';
import type { BlobEraserPort, VaultBlobs } from '@prometheus/infra-ports';
import { sql } from 'kysely';

/**
 * Drains `vault.blob_erasure_queue` (ENG-T5 H5, ADR-S-T5-02): the transactional outbox that the `vault.document` triggers
 * fill in the SAME transaction that drops a blob reference (document delete, U-2 cascade, retention purge, WF-04
 * quarantine cleanup, the expiry or U-2 cascade of a Stage 8 handover archive in `exports`). Kicked after every successful account erasure and on every WF-21 tick, so a crash between the
 * commit and the object deletion only delays it. Deleting is idempotent: a missing object is success.
 *
 * Quarantine keys carry a 10 minute `not_before` (a presigned PUT of <= 5 minutes can still land after the row is gone),
 * which the bucket's 1 day lifecycle rule backs up. A key may name a PREFIX (multi-page previews): the exact key and every
 * object under `<key>/` are removed. A key `doc/<id>/<q|c|p>` of a document that is gone or withdrawn also purges the durable validation records of that document
 * (`DurableRecordPurgePort`, ENG-T8 P8a N-1) once no run of it is active; while one is, the row waits 5 minutes and pages P1 after 24 hours. A drain claims its rows for 5 minutes (`FOR UPDATE SKIP LOCKED`). A failing row backs off `least(2^attempts, 60)` minutes and pages P1 from attempt 5.
 */
export const DRAIN_BATCH = 100;
export const STUCK_AFTER_ATTEMPTS = 5;
/** How long a drainer owns the rows it claimed. */
export const CLAIM_MS = 5 * 60_000;

/** The engine's records of a document's validation runs (workflow inputs and step outputs hold the hashes of the document). */
export interface DurableRecordPurgePort {
  /** Deletes every run of the document; `ACTIVE` (nothing deleted) while one is queued or running. */
  purgeDocumentRecords(documentId: string): Promise<'PURGED' | 'ACTIVE'>;
}

/** A queue row waits this long while a validation run is still active. */
export const ACTIVE_RUN_RETRY_MINUTES = 5;
/** After this long in the queue, a purge still blocked by an active run pages. */
export const ACTIVE_RUN_STUCK_HOURS = 24;
const DOCUMENT_KEY = /^doc\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[qcp]$/;

export interface DrainReport {
  readonly deleted: number;
  readonly failed: number;
}

export class BlobErasureDrainer {
  /**
   * Documents already paged as stuck by this drainer (P8a delta N-1): a document has up to three queue rows (`/q`, `/c`, `/p`) and each is retried every 5 minutes, so paging per row per pass
   * would repeat the same P1 36 times a day. One page per document per process; the entry goes when the document's records are purged, so a later recurrence pages again.
   */
  private readonly pagedStuck = new Set<string>();

  constructor(
    private readonly db: Database,
    private readonly blobs: VaultBlobs,
    private readonly log: (event: Record<string, unknown>) => void,
    /** Absent where no validation workflow is registered (no durable records exist then). */
    private readonly durable?: DurableRecordPurgePort,
  ) {}

  /** The document row is gone, or was rejected by an Article 9 withdrawal: nothing of it may stay anywhere. */
  private async documentErased(documentId: string): Promise<boolean> {
    const r = await sql<{ erased: boolean }>`
      SELECT NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.id = ${documentId}::uuid
                          AND NOT (d.validation_status = 'REJECTED'
                                   AND coalesce(d.report_json->'reason_codes' @> '["CONSENT_WITHDRAWN"]'::jsonb, false))) AS erased`.execute(
      this.db,
    );
    return r.rows[0]?.erased === true;
  }

  private eraser(bucket: string): BlobEraserPort | undefined {
    return bucket === 'quarantine'
      ? this.blobs.quarantine
      : bucket === 'clean-vault'
        ? this.blobs.cleanVault
        : bucket === 'exports'
          ? this.blobs.exports
          : undefined;
  }

  async drain(limit = DRAIN_BATCH): Promise<DrainReport> {
    // claim: due rows are pushed CLAIM_MS ahead under SKIP LOCKED, so two drainers never work the same row; a crashed
    // drainer's rows simply come due again
    const due = await sql<{
      bucket: string;
      object_key: string;
      attempts: number;
      claimed: string;
      stale: boolean;
    }>`
      UPDATE vault.blob_erasure_queue SET not_before = now() + ${CLAIM_MS} * interval '1 millisecond'
       WHERE ctid IN (SELECT ctid FROM vault.blob_erasure_queue WHERE not_before <= now()
                       ORDER BY enqueued_at, object_key LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING bucket, object_key, attempts, not_before::text AS claimed,
                enqueued_at < now() - ${ACTIVE_RUN_STUCK_HOURS} * interval '1 hour' AS stale`.execute(
      this.db,
    );
    let deleted = 0;
    let failed = 0;
    for (const row of due.rows) {
      const eraser = this.eraser(row.bucket);
      try {
        if (eraser === undefined) throw new Error('unknown bucket');
        await eraser.deleteObject(row.object_key);
        for (const key of await eraser.listKeys(`${row.object_key}/`)) await eraser.deleteObject(key);
        const documentId = DOCUMENT_KEY.exec(row.object_key)?.[1];
        if (documentId !== undefined && (await this.documentErased(documentId))) {
          const state =
            this.durable === undefined ? 'PURGED' : await this.durable.purgeDocumentRecords(documentId);
          if (state === 'ACTIVE') {
            // a run of the document is still going: its records go once it ends, and its own cleanup removes what it wrote
            await sql`
              UPDATE vault.blob_erasure_queue SET not_before = now() + ${ACTIVE_RUN_RETRY_MINUTES} * interval '1 minute'
               WHERE bucket = ${row.bucket} AND object_key = ${row.object_key} AND not_before = ${row.claimed}::timestamptz`.execute(
              this.db,
            );
            if (row.stale && !this.pagedStuck.has(documentId)) {
              this.pagedStuck.add(documentId);
              this.log({ event: 'DURABLE_RECORD_ERASURE_STUCK', severity: 'P1', documentId });
            }
            continue;
          }
          this.pagedStuck.delete(documentId);
        }
        // a withdrawal that re-queued the key since the claim moved `not_before`: that row is a newer erasure and stays
        await sql`
          DELETE FROM vault.blob_erasure_queue
           WHERE bucket = ${row.bucket} AND object_key = ${row.object_key} AND not_before = ${row.claimed}::timestamptz`.execute(
          this.db,
        );
        deleted += 1;
      } catch {
        failed += 1;
        await sql`
          UPDATE vault.blob_erasure_queue
             SET attempts = attempts + 1,
                 not_before = now() + least(power(2, attempts), 60) * interval '1 minute'
           WHERE bucket = ${row.bucket} AND object_key = ${row.object_key}`.execute(this.db);
        if (row.attempts + 1 >= STUCK_AFTER_ATTEMPTS)
          this.log({
            event: 'BLOB_ERASURE_STUCK',
            severity: 'P1',
            bucket: row.bucket,
            attempts: row.attempts + 1,
          });
      }
    }
    return { deleted, failed };
  }
}
