import { ApiError, SUBMIT_CONFIRMATION_COPY_KEY, type MarkSubmittedRequest } from '@prometheus/contracts';
import { copySha256 } from '@prometheus/copy';
import type { ServerEventPort, VaultBlobStorePort } from '@prometheus/infra-ports';
import type {
  ApplicationRecord,
  ChecklistLine,
  PackItem,
  Stage6Store,
  SubmitEvidence,
} from './stage6-ports.js';

/** Download links live 5 minutes (ENG-T5 5.4): long enough to start a download, too short to be shared. */
export const DOWNLOAD_TTL_SECONDS = 300;

const EXTENSION: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

/** ASCII-only, portal-safe filename: the requirement code (already `[A-Z0-9_]`) plus a short, stable document suffix. */
export function packFilename(requirementCode: string, documentId: string, mime: string): string {
  return `${requirementCode}-${documentId.slice(0, 8)}.${EXTENSION[mime] ?? 'bin'}`;
}

export interface Stage6Deps {
  readonly store: Stage6Store;
  /** Absent when the document pipeline is not composed: downloads are then `null`, state transitions still work. */
  readonly blobs: VaultBlobStorePort | undefined;
  readonly now: () => Date;
  /** Funnel steps 8 (`stage6_pack_ready`) and 9 (`portal_submitted`): told AFTER the commit. Absent in compositions that run no analytics. */
  readonly events?: ServerEventPort;
}

/**
 * Stage 6 guided self-submission (ENG-T5 5.4). The platform never submits for the applicant: it hands over a pack and
 * records that the applicant did. Every read and write is scoped to the caller (a foreign id is a 404, never a 403).
 */
export class Stage6Service {
  constructor(private readonly d: Stage6Deps) {}

  async list(applicantId: string): Promise<{ applications: Array<Record<string, unknown>> }> {
    const rows = await this.d.store.list(applicantId);
    return { applications: await Promise.all(rows.map((r) => this.view(r))) };
  }

  async get(applicantId: string, id: string): Promise<Record<string, unknown>> {
    const row = await this.d.store.detail(applicantId, id);
    if (row === undefined) throw new ApiError('NOT_FOUND');
    return this.view(row);
  }

  /** Idempotent: a second call keeps the first `swap_locked_at` and re-issues fresh links. */
  async submissionPack(applicantId: string, id: string): Promise<Record<string, unknown>> {
    const r = await this.d.store.lockForPack(applicantId, id);
    switch (r.kind) {
      case 'NOT_FOUND':
        throw new ApiError('NOT_FOUND');
      case 'WRONG_STATUS':
        throw new ApiError('STATE_CONFLICT', `the application is ${r.status}, not READY_TO_SUBMIT`);
      case 'OPEN_SWAP_DELTA':
        throw new ApiError('STATE_CONFLICT', 'an upgrade payment for this application is still open');
      case 'CHECKLIST_OPEN':
        throw new ApiError('STATE_CONFLICT', `${r.open} mandatory documents are not validated`);
      case 'LOCKED':
        if (r.firstLock) this.d.events?.emit(applicantId, 'stage6_pack_ready');
        return {
          application_id: id,
          swap_locked_at: r.swapLockedAt.toISOString(),
          manifest: await Promise.all(r.items.map((i) => this.packEntry(i))),
        };
    }
  }

  async markSubmitted(
    applicantId: string,
    id: string,
    input: MarkSubmittedRequest,
    evidence: SubmitEvidence,
  ): Promise<Record<string, unknown>> {
    // the legal checkbox: refused without it, and the hash must be the text of that key in that locale (recomputed from the registry)
    const c = input.confirmation;
    if (c === undefined) throw new ApiError('SUBMISSION_CONFIRMATION_REQUIRED');
    if (c.copy_key !== SUBMIT_CONFIRMATION_COPY_KEY || c.copy_sha256 !== copySha256(c.locale, c.copy_key))
      throw new ApiError(
        'CONSENT_INVALID',
        `${SUBMIT_CONFIRMATION_COPY_KEY} must be sent with the hash of the text shown`,
      );
    const r = await this.d.store.markSubmitted(
      applicantId,
      id,
      {
        externalApplicationRef: input.external_application_ref,
        receiptDocumentId: input.receipt_document_id,
        confirmation: { copyKey: c.copy_key, copySha256: c.copy_sha256, locale: c.locale },
      },
      evidence,
    );
    switch (r.kind) {
      case 'NOT_FOUND':
        throw new ApiError('NOT_FOUND');
      case 'WRONG_STATUS':
        throw new ApiError('STATE_CONFLICT', `the application is ${r.status}`);
      case 'OPEN_SWAP_DELTA':
        throw new ApiError('STATE_CONFLICT', 'an upgrade payment for this application is still open');
      case 'CHECKLIST_OPEN':
        throw new ApiError('STATE_CONFLICT', `${r.open} mandatory documents are not validated`);
      case 'RECEIPT_NOT_FOUND':
        throw new ApiError('NOT_FOUND', 'receipt document');
      case 'SUBMITTED':
        this.d.events?.emit(applicantId, 'portal_submitted');
        return {
          application_id: id,
          status: 'SUBMITTED',
          submitted_at: r.submittedAt.toISOString(),
          portal_check_scheduled: r.remindersScheduled,
        };
    }
  }

  async setReminders(applicantId: string, id: string, enabled: boolean): Promise<Record<string, unknown>> {
    const r = await this.d.store.setReminders(applicantId, id, enabled);
    if (r.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    return { application_id: id, portal_reminders_enabled: r.enabled, portal_check_scheduled: r.scheduled };
  }

  async decide(applicantId: string, id: string, outcome: string): Promise<Record<string, unknown>> {
    const r = await this.d.store.decide(applicantId, id, outcome);
    switch (r.kind) {
      case 'NOT_FOUND':
        throw new ApiError('NOT_FOUND');
      case 'WRONG_STATUS':
        throw new ApiError('STATE_CONFLICT', `the application is ${r.status}, not SUBMITTED`);
      case 'DECIDED':
        return {
          application_id: id,
          status: 'DECISION_RECEIVED',
          decision_outcome: outcome,
          purge_after: r.purgeAfter?.toISOString() ?? null,
        };
    }
  }

  private async view(r: ApplicationRecord): Promise<Record<string, unknown>> {
    const checklist = await Promise.all(r.checklist.map((c) => this.line(c)));
    return { ...r, checklist };
  }

  private async line(c: ChecklistLine): Promise<Record<string, unknown>> {
    if (c.document === null) return { ...c, document: null };
    const { cleanKey, ...document } = c.document;
    const url =
      cleanKey === null
        ? null
        : await this.download(cleanKey, packFilename(c.requirement_code, document.id, document.mime));
    return {
      ...c,
      document: { ...document, download_url: url?.url ?? null, download_expires_at: url?.expiresAt ?? null },
    };
  }

  private async packEntry(i: PackItem): Promise<Record<string, unknown>> {
    const filename = packFilename(i.requirement_code, i.document_id, i.mime);
    const url = await this.download(i.cleanKey, filename);
    return {
      requirement_code: i.requirement_code,
      document_id: i.document_id,
      filename,
      mime: i.mime,
      size_bytes: i.size_bytes,
      sha256: i.sha256,
      pades_present: i.pades_present,
      download_url: url?.url ?? null,
      download_expires_at: url?.expiresAt ?? null,
    };
  }

  private async download(
    key: string,
    filename: string,
  ): Promise<{ url: string; expiresAt: string } | undefined> {
    if (this.d.blobs === undefined) return undefined;
    const url = await this.d.blobs.presign({
      op: 'GET',
      bucket: 'clean-vault',
      key,
      ttlSeconds: DOWNLOAD_TTL_SECONDS,
      audience: 'CLIENT',
      downloadName: filename,
    });
    return { url, expiresAt: new Date(this.d.now().getTime() + DOWNLOAD_TTL_SECONDS * 1000).toISOString() };
  }
}
