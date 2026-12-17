import { ApiError } from '@prometheus/contracts';
import type {
  BlobEraserPort,
  RateLimitPort,
  VaultBlobStorePort,
  VaultObjectStreamPort,
} from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import {
  HANDOVER_ARCHIVES_PER_HOUR,
  HANDOVER_LINK_TTL_SECONDS,
  HANDOVER_MAX_BYTES,
  HANDOVER_MIN_REMAINING_MS,
  archiveRoot,
  blueprintPath,
  documentPath,
  exportExpiresAt,
  exportObjectKey,
} from '../domain/handover-archive.js';
import { ArchiveSourceChanged, ArchiveTooLarge, planArchive, type ArchiveSource } from './archive-plan.js';

/** A sanitised document of the applicant that may go into the archive (`clean-vault` object, `VALIDATED` or a submission receipt). */
export interface HandoverDocument {
  readonly id: string;
  readonly requirementCode: string;
  readonly mime: string;
  readonly sizeBytes: number;
  readonly cleanKey: string;
  readonly purgeAfter: Date | null;
}

export interface HandoverBlueprint {
  readonly applicationId: string;
  /** The compiled blueprint: Wiki-derived programme facts, never an applicant's data. */
  readonly payload: unknown;
}

export interface HandoverExportRow {
  readonly id: string;
  readonly applicantId: string;
  readonly exportBlob: string;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

/** Persistence of the Stage 8 archive (`vault.handover_export` and its expiry timer). Every method is one transaction over `app_core`. */
export interface HandoverStore {
  /** What the applicant may take with them: only their own documents with a sanitised object, only blueprints of their own applications. */
  plan(
    applicantId: string,
    notBefore: Date,
  ): Promise<{
    readonly documents: readonly HandoverDocument[];
    readonly blueprints: readonly HandoverBlueprint[];
  }>;
  /**
   * Inserts the export row and arms its `HANDOVER_EXPORT_EXPIRE` timer in one transaction; `APPLICANT_GONE`: the applicant was erased meanwhile; `DOCUMENT_WITHDRAWN`: the Art. 9 consent of one of
   * `documentIds` was withdrawn after the plan was read (A1 H-4: the withdrawal deletes the applicant's archives, so a row recorded after it would hold an erased document).
   */
  insertExport(
    row: HandoverExportRow,
    documentIds: readonly string[],
  ): Promise<'INSERTED' | 'APPLICANT_GONE' | 'DOCUMENT_WITHDRAWN'>;
  /**
   * True while the export row exists AND every document in it still exists. A row gone means an erasure (U-2) landed meanwhile; a document
   * gone means a purge did: either way the object written next to it must not be served.
   */
  exportStillValid(id: string, documentIds: readonly string[]): Promise<boolean>;
  /** Deletes the row; the `AFTER DELETE` trigger enqueues its object for erasure in the same transaction. */
  deleteExport(id: string): Promise<void>;
}

export interface HandoverDeps {
  readonly store: HandoverStore;
  readonly links: VaultBlobStorePort;
  readonly objects: VaultObjectStreamPort;
  readonly exportsEraser: BlobEraserPort;
  readonly rateLimit: RateLimitPort;
  readonly ids: IdGen;
  readonly now: () => Date;
  readonly season: string;
  readonly log: (event: Record<string, unknown>) => void;
}

const HOUR_SECONDS = 3600;

/**
 * Stage 8 Clean Handover ZIP (ENG-T6 M-A4, F-16). Scope is the caller's own sanitised `clean-vault` documents, the compiled blueprints of their
 * applications and their submission receipts: nothing is read from `quarantine`, and no filename the applicant chose reaches the archive.
 *
 * The export row is written BEFORE the object, so every object in `exports` has a row whose deletion (expiry, U-2 cascade) enqueues it for
 * erasure; after the write the row is looked at again, so an erasure that raced the build never leaves an object behind. The archive never
 * outlives the earliest `purge_after` of a document it contains and never lives past 24 h; the documents' retention clocks are NOT touched
 * here (the vault retention sweep is their only writer, so an archive can never clear or extend one).
 */
export class HandoverService {
  constructor(private readonly d: HandoverDeps) {}

  async archive(applicantId: string): Promise<Record<string, unknown>> {
    const rate = await this.d.rateLimit.hit(
      `vault-handover:${applicantId}`,
      HANDOVER_ARCHIVES_PER_HOUR,
      HOUR_SECONDS,
    );
    if (!rate.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
    const createdAt = this.d.now();
    const notBefore = new Date(createdAt.getTime() + HANDOVER_MIN_REMAINING_MS);
    const { documents, blueprints } = await this.d.store.plan(applicantId, notBefore);
    const sources = this.sourcesOf(documents, blueprints);
    if (sources.length === 0) throw new ApiError('STATE_CONFLICT', 'there is nothing to hand over yet');
    const expiresAt = exportExpiresAt(
      createdAt,
      documents.map((x) => x.purgeAfter),
    );
    if (expiresAt === null) throw new ApiError('STATE_CONFLICT', 'there is nothing to hand over yet');

    const exportId = this.d.ids.next();
    const key = exportObjectKey(exportId, this.d.season);
    let plan;
    try {
      plan = await planArchive(this.d.objects, sources, HANDOVER_MAX_BYTES);
    } catch (error) {
      throw this.refusal(error);
    }
    const row: HandoverExportRow = {
      id: exportId,
      applicantId,
      exportBlob: key,
      sizeBytes: plan.length,
      createdAt,
      expiresAt,
    };
    const recorded = await this.d.store.insertExport(
      row,
      documents.map((x) => x.id),
    );
    if (recorded === 'APPLICANT_GONE') throw new ApiError('NOT_FOUND');
    if (recorded === 'DOCUMENT_WITHDRAWN') throw this.refusal(new ArchiveSourceChanged());
    try {
      await this.d.objects.putExport(key, plan.stream(), plan.length);
      // an erasure (U-2) that landed while the object was being written deleted the row and enqueued the key BEFORE the object existed; a
      // purge in the same window left the archive holding a document that no longer exists (the row is deleted below, so its object follows)
      if (
        !(await this.d.store.exportStillValid(
          exportId,
          documents.map((x) => x.id),
        ))
      ) {
        await this.d.exportsEraser.deleteObject(key);
        throw new ApiError('NOT_FOUND');
      }
    } catch (error) {
      await this.d.store.deleteExport(exportId);
      if (error instanceof ApiError) throw error;
      throw this.refusal(error);
    }
    const url = await this.d.links.presign({
      op: 'GET',
      bucket: 'exports',
      key,
      ttlSeconds: HANDOVER_LINK_TTL_SECONDS,
      audience: 'CLIENT',
      downloadName: `${archiveRoot(this.d.season)}.zip`,
      responseContentType: 'application/zip',
    });
    this.d.log({ event: 'HANDOVER_ARCHIVE_CREATED', severity: 'P3', exportId, entries: sources.length });
    return {
      export_id: exportId,
      download_url: url,
      expires_in: HANDOVER_LINK_TTL_SECONDS,
      size_bytes: plan.length,
      entries: sources.length,
      archive_expires_at: expiresAt.toISOString(),
    };
  }

  private sourcesOf(
    documents: readonly HandoverDocument[],
    blueprints: readonly HandoverBlueprint[],
  ): ArchiveSource[] {
    const season = this.d.season;
    const taken = new Set<string>();
    const sources: ArchiveSource[] = [
      ...documents.map((x): ArchiveSource => {
        // 8 hex characters of the id; the whole id on the (astronomically rare) collision, so two documents never share a path
        const short = documentPath(season, x.requirementCode, x.id, x.mime);
        const path = taken.has(short) ? documentPath(season, x.requirementCode, x.id, x.mime, 32) : short;
        taken.add(path);
        return { kind: 'BLOB', path, key: x.cleanKey, size: x.sizeBytes };
      }),
      ...blueprints.map((x): ArchiveSource => ({
        kind: 'BYTES',
        path: blueprintPath(season, x.applicationId),
        bytes: new TextEncoder().encode(`${JSON.stringify(x.payload, null, 2)}\n`),
      })),
    ];
    return sources.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  private refusal(error: unknown): Error {
    if (error instanceof ArchiveTooLarge)
      return new ApiError('PAYLOAD_TOO_LARGE', 'the archive would exceed 150 MiB');
    if (error instanceof ArchiveSourceChanged)
      return new ApiError('STATE_CONFLICT', 'a document changed while the archive was built; try again');
    return error instanceof Error ? error : new Error('handover archive failed');
  }
}
