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
 * object under `<key>/` are removed. A drain claims its rows for 5 minutes (`FOR UPDATE SKIP LOCKED`). A failing row backs off `least(2^attempts, 60)` minutes and pages P1 from attempt 5.
 */
export const DRAIN_BATCH = 100;
export const STUCK_AFTER_ATTEMPTS = 5;
/** How long a drainer owns the rows it claimed. */
export const CLAIM_MS = 5 * 60_000;

export interface DrainReport {
  readonly deleted: number;
  readonly failed: number;
}

export class BlobErasureDrainer {
  constructor(
    private readonly db: Database,
    private readonly blobs: VaultBlobs,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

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
    const due = await sql<{ bucket: string; object_key: string; attempts: number }>`
      UPDATE vault.blob_erasure_queue SET not_before = now() + ${CLAIM_MS} * interval '1 millisecond'
       WHERE ctid IN (SELECT ctid FROM vault.blob_erasure_queue WHERE not_before <= now()
                       ORDER BY enqueued_at, object_key LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING bucket, object_key, attempts`.execute(this.db);
    let deleted = 0;
    let failed = 0;
    for (const row of due.rows) {
      const eraser = this.eraser(row.bucket);
      try {
        if (eraser === undefined) throw new Error('unknown bucket');
        await eraser.deleteObject(row.object_key);
        for (const key of await eraser.listKeys(`${row.object_key}/`)) await eraser.deleteObject(key);
        await sql`DELETE FROM vault.blob_erasure_queue WHERE bucket = ${row.bucket} AND object_key = ${row.object_key}`.execute(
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
