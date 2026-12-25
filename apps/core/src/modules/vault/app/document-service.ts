import { copySha256 } from '@prometheus/copy';
import {
  ART9_CONSENT_COPY_KEY,
  ApiError,
  type ConfirmRequest,
  type DocumentMime,
  type DocumentView,
  type UploadUrlRequest,
} from '@prometheus/contracts';
import type { RateLimitPort, VaultBlobStorePort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import { handlingOf, isHealthLike, isInPersonOnly } from '../domain/requirement-handling.js';

/** `<= 5 min` for every link the vault hands out (ENG-T5 5.2). */
export const LINK_TTL_SECONDS = 300;

/**
 * Per-applicant limits of the upload surface (reviewer M-4): the sandbox is a shared, single-file resource, so one student must not be
 * able to fill its queue or the quarantine bucket. Numbers: 30 upload slots and 20 confirms (= sandbox jobs) per hour, at most 10 slots
 * open (unconfirmed) at once; a slot unconfirmed for 30 minutes is deleted by the WF-21 sweep together with its quarantine object.
 */
export const UPLOAD_SLOTS_PER_HOUR = 30;
export const SANDBOX_JOBS_PER_HOUR = 20;
export const MAX_OPEN_UPLOADS = 10;
export const UNCONFIRMED_UPLOAD_TTL_MS = 30 * 60_000;
const HOUR_SECONDS = 3600;

export interface DocumentRow {
  readonly id: string;
  readonly applicantId: string;
  readonly slotGroupId: string;
  readonly documentType: string;
  readonly status: string;
  readonly mime: DocumentMime;
  readonly sizeBytes: number;
  readonly quarantineKey: string | null;
  readonly cleanKey: string | null;
  readonly sha256: string | null;
  readonly outSha256: string | null;
  readonly padesPresent: boolean;
  readonly reasonCodes: readonly string[];
}

export type ConfirmResult = 'OK' | 'NOT_FOUND' | 'WRONG_STATUS' | 'HASH_CONFLICT';

export interface DocumentStore {
  /** Creates the PENDING row of a slot the applicant owns; `undefined` for a foreign or unknown slot group. */
  createUpload(args: {
    readonly id: string;
    readonly applicantId: string;
    readonly slotGroupId: string;
    readonly mime: DocumentMime;
    readonly sizeBytes: number;
    /** A health slot: the Art. 9 consent bound to the upload, recorded in the same transaction as the document row. */
    readonly art9Consent?: { readonly copyKey: string; readonly copySha256: string; readonly locale: string };
  }): Promise<{ readonly documentType: string; readonly quarantineKey: string } | undefined>;
  find(applicantId: string, documentId: string): Promise<DocumentRow | undefined>;
  /**
   * True when no application bound to the slot group can still be changed by a document (submitted or locked for submission);
   * `undefined` for a slot group the applicant does not own (or that does not exist): the caller answers 404 first.
   */
  isSlotFrozen(applicantId: string, slotGroupId: string): Promise<boolean | undefined>;
  /** The requirement code of a slot group the applicant owns and the phase of every checklist item bound to it; `undefined` when it is not theirs. */
  slotProfile(
    applicantId: string,
    slotGroupId: string,
  ): Promise<{ readonly requirementCode: string; readonly phases: readonly string[] } | undefined>;
  /** Slots the applicant has opened and not confirmed. */
  countOpenUploads(applicantId: string): Promise<number>;
  /** Stores the client's hash once (a different second hash is a conflict). */
  confirm(applicantId: string, documentId: string, sha256: string): Promise<ConfirmResult>;
}

/** Starts WF-04 under the deterministic id `wf04:{document_id}` (a second start joins the run). */
const frozenSlot = (): ApiError =>
  new ApiError(
    'STATE_CONFLICT',
    'every application this document serves is submitted or locked for submission',
  );

/**
 * ENG-T7 M-Q A: a health document is uploaded only under the explicit Art. 9 consent, bound to the exact text the student saw. Absent: 422 ART9_CONSENT_REQUIRED; present but not the registered
 * COPY-U1 text (hash recomputed here from `@prometheus/copy` for the stated locale): 422 CONSENT_INVALID. Nothing is trusted from the client but its claim of WHICH text it showed.
 */
function art9Consent(body: UploadUrlRequest): { copyKey: string; copySha256: string; locale: string } {
  const c = body.art9_consent;
  if (c === undefined) throw new ApiError('ART9_CONSENT_REQUIRED');
  if (c.copy_key !== ART9_CONSENT_COPY_KEY || c.copy_sha256 !== copySha256(c.locale, ART9_CONSENT_COPY_KEY))
    throw new ApiError('CONSENT_INVALID', `${ART9_CONSENT_COPY_KEY} must bind the shown text (${c.locale})`);
  return { copyKey: c.copy_key, copySha256: c.copy_sha256, locale: c.locale };
}

export interface DocumentValidationPort {
  start(documentId: string): Promise<void>;
}

export interface DocumentServiceDeps {
  readonly store: DocumentStore;
  readonly blobs: VaultBlobStorePort;
  readonly validation: DocumentValidationPort;
  readonly rateLimit: RateLimitPort;
  readonly ids: IdGen;
  readonly now: () => Date;
}

/**
 * The applicant-facing side of the vault: a presigned PUT into `quarantine`, a confirm that starts WF-04, and the status read
 * with a short-lived link to the sanitised document. Ownership is enforced by the store (a foreign id is a 404).
 */
export class DocumentService {
  constructor(private readonly d: DocumentServiceDeps) {}

  async uploadUrl(applicantId: string, body: UploadUrlRequest): Promise<Record<string, unknown>> {
    const rate = await this.d.rateLimit.hit(
      `vault-upload:${applicantId}`,
      UPLOAD_SLOTS_PER_HOUR,
      HOUR_SECONDS,
    );
    if (!rate.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
    if ((await this.d.store.countOpenUploads(applicantId)) >= MAX_OPEN_UPLOADS)
      throw new ApiError('RATE_LIMITED', 'too many unconfirmed uploads', { retryAfterSeconds: 60 });
    const frozen = await this.d.store.isSlotFrozen(applicantId, body.slot_group_id);
    if (frozen === undefined) throw new ApiError('NOT_FOUND');
    if (frozen) throw frozenSlot();
    const profile = await this.d.store.slotProfile(applicantId, body.slot_group_id);
    if (profile === undefined) throw new ApiError('NOT_FOUND');
    // health data presented in person is never uploaded (TC-18 7)
    const handling = handlingOf(profile.requirementCode);
    if (isInPersonOnly(handling, profile.phases))
      throw new ApiError('STATE_CONFLICT', 'this document is presented in person on arrival');
    const consent = isHealthLike(handling) ? art9Consent(body) : undefined;
    const id = this.d.ids.next();
    const slot = await this.d.store.createUpload({
      id,
      applicantId,
      slotGroupId: body.slot_group_id,
      mime: body.mime,
      sizeBytes: body.size_bytes,
      ...(consent === undefined ? {} : { art9Consent: consent }),
    });
    if (slot === undefined) throw new ApiError('NOT_FOUND');
    // the browser contract names the type itself and the edge adds what the store needs (ADR-S-T8-17 decision 7): only the URL of the link is used
    const { url } = await this.d.blobs.presignPut({
      bucket: 'quarantine',
      key: slot.quarantineKey,
      ttlSeconds: LINK_TTL_SECONDS,
      audience: 'CLIENT',
      contentType: body.mime,
      contentLength: body.size_bytes,
    });
    return {
      document_id: id,
      upload_url: url,
      method: 'PUT',
      headers: { 'content-type': body.mime },
      expires_at: new Date(this.d.now().getTime() + LINK_TTL_SECONDS * 1000).toISOString(),
    };
  }

  async confirm(
    applicantId: string,
    documentId: string,
    body: ConfirmRequest,
  ): Promise<Record<string, unknown>> {
    const doc = await this.d.store.find(applicantId, documentId);
    if (doc === undefined) throw new ApiError('NOT_FOUND');
    if (doc.status !== 'PENDING' && doc.status !== 'VALIDATING')
      throw new ApiError('STATE_CONFLICT', `the document is ${doc.status}`);
    if (await this.d.store.isSlotFrozen(applicantId, doc.slotGroupId)) throw frozenSlot();
    // a confirm that finds the run already going (a retried request) does not cost a new sandbox job
    if (doc.status === 'PENDING') {
      const rate = await this.d.rateLimit.hit(
        `vault-sandbox:${applicantId}`,
        SANDBOX_JOBS_PER_HOUR,
        HOUR_SECONDS,
      );
      if (!rate.allowed)
        throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
    }
    if (doc.quarantineKey === null) throw new ApiError('STATE_CONFLICT', 'the upload slot is closed');
    const stored = await this.d.blobs.head('quarantine', doc.quarantineKey);
    if (stored === undefined) throw new ApiError('STATE_CONFLICT', 'no upload was received');
    if (stored.sizeBytes !== doc.sizeBytes)
      throw new ApiError('VALIDATION_FAILED', 'the uploaded size differs from the declared size');
    const confirmed = await this.d.store.confirm(applicantId, documentId, body.sha256);
    if (confirmed === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (confirmed === 'WRONG_STATUS')
      throw new ApiError('STATE_CONFLICT', 'the document already has a verdict');
    if (confirmed === 'HASH_CONFLICT')
      throw new ApiError('STATE_CONFLICT', 'the document was confirmed with another hash');
    await this.d.validation.start(documentId);
    return { document_id: documentId, status: 'VALIDATING' };
  }

  async get(applicantId: string, documentId: string): Promise<DocumentView> {
    const doc = await this.d.store.find(applicantId, documentId);
    if (doc === undefined) throw new ApiError('NOT_FOUND');
    const downloadable =
      (doc.status === 'VALIDATED' || doc.status === 'NEEDS_HUMAN_GLANCE') && doc.cleanKey !== null;
    const url = downloadable
      ? await this.d.blobs.presignGet({
          bucket: 'clean-vault',
          key: doc.cleanKey ?? '',
          ttlSeconds: LINK_TTL_SECONDS,
          audience: 'CLIENT',
        })
      : null;
    return {
      id: doc.id,
      slot_group_id: doc.slotGroupId,
      document_type: doc.documentType,
      validation_status: doc.status as DocumentView['validation_status'],
      reason_codes: [...doc.reasonCodes],
      size_bytes: doc.sizeBytes,
      mime: doc.mime,
      pades_present: doc.padesPresent,
      download_url: url,
      download_expires_at:
        url === null ? null : new Date(this.d.now().getTime() + LINK_TTL_SECONDS * 1000).toISOString(),
      sha256: doc.sha256,
      // a hash recorded for a run still VALIDATING belongs to no verdict yet (and a withdrawal may erase it): shown only once decided
      out_sha256: doc.status === 'VALIDATING' ? null : doc.outSha256,
    };
  }
}
