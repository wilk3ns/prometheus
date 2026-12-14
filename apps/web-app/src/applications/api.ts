import { apiPath } from '@prometheus/api-client';
import type {
  DocumentMime,
  DocumentView,
  EssayReviewView,
  UploadUrlResponse,
  ValidationStatus,
} from '@prometheus/contracts';
import { session } from '../session/app-session';

/**
 * The Stage 4 calls of the application workspace (apps/core `modules/apps` + `modules/vault` + `modules/msg` http routes, all `aud=app`,
 * scoped to the caller). `GET /applications` has no contracts response schema (CONTRACT_GAP, hand-back): the types below mirror
 * `Stage6Service.view` / `ChecklistLine` at the branch head. The vault DTOs are the contracts' own types (types only: no zod in the
 * bundle). Nothing here is stored: upload and download URLs are bearer secrets held in memory for one action.
 */

export type { DocumentMime, DocumentView, EssayReviewView, UploadUrlResponse, ValidationStatus };

export type ApplicationStatus =
  | 'PAID_RESOLVING_REQ'
  | 'OPS_REVIEW_REQ'
  | 'COLLECTING_DOCS'
  | 'READY_TO_SUBMIT'
  | 'SUBMITTED'
  | 'DECISION_RECEIVED'
  | 'HANDED_OVER'
  | (string & {});

/** Checklist item states of `apps.checklist_item` (db CHECK): the document of a line is linked only once it is VALIDATED. */
export type ChecklistStatus = 'MISSING' | 'NEEDS_REVISION' | 'VALIDATED' | 'WAIVED' | (string & {});

export interface ChecklistDocument {
  readonly id: string;
  readonly mime: string;
  readonly size_bytes: number;
  readonly sha256: string | null;
  readonly pades_present: boolean;
  /** `<= 5 min` link to the sanitised document; never stored, opened only by the student's click. */
  readonly download_url: string | null;
  readonly download_expires_at: string | null;
}

export interface ChecklistLine {
  readonly id: string;
  readonly slot_group_id: string;
  readonly requirement_code: string;
  readonly is_mandatory: boolean;
  readonly status: ChecklistStatus;
  readonly constraints: Readonly<Record<string, unknown>>;
  readonly due_at: string | null;
  readonly document: ChecklistDocument | null;
}

export type DocumentPhase = 'SUBMISSION' | 'POST_ADMISSION' | 'ON_ARRIVAL';

/** The parts of the compiled blueprint the workspace reads (phases of the documents; the minor consent forms). */
export interface BlueprintView {
  readonly documents?: readonly { readonly requirement_code: string; readonly phase: DocumentPhase }[];
  readonly minor_consents?: readonly { readonly code: string; readonly phase: DocumentPhase }[];
}

export interface Citation {
  readonly field_path: string;
  readonly source_url: string;
  readonly retrieved_at: string | null;
  readonly verbatim_quote: string | null;
}

export interface Application {
  readonly id: string;
  readonly status: ApplicationStatus;
  readonly program_id: string;
  readonly admission_season: string;
  readonly eligibility_verdict: string | null;
  readonly eligibility_reasons: readonly string[];
  readonly blueprint: BlueprintView | null;
  readonly citations: readonly Citation[];
  readonly checklist: readonly ChecklistLine[];
  readonly portal_url: string | null;
  readonly sends_email_notifications: boolean;
  readonly swap_locked_at: string | null;
  readonly portal_reminders_enabled: boolean;
  readonly submitted_at: string | null;
  readonly official_deadline_at: string | null;
  readonly decision_outcome: string | null;
}

export const listApplications = (signal?: AbortSignal): Promise<readonly Application[]> =>
  session.api
    .get<{ applications: readonly Application[] }>(
      apiPath`/api/v1/applications`,
      signal === undefined ? {} : { signal },
    )
    .then((body) => body.applications);

/** `POST /documents/upload-url` (201): a `<= 5 min` presigned PUT into quarantine, type and size signed into it. */
export const requestUploadUrl = (
  body: { readonly slot_group_id: string; readonly size_bytes: number; readonly mime: DocumentMime },
  signal?: AbortSignal,
): Promise<UploadUrlResponse> =>
  session.api.post<UploadUrlResponse>(
    apiPath`/api/v1/documents/upload-url`,
    body,
    signal === undefined ? {} : { signal },
  );

/** `POST /documents/:id/confirm` (202): the client's hash of the bytes it sent; the sandbox recomputes it. Idempotent. */
export const confirmUpload = (
  documentId: string,
  sha256: string,
  idempotencyKey: string,
): Promise<{ readonly document_id: string; readonly status: ValidationStatus }> =>
  session.api.post(apiPath`/api/v1/documents/${documentId}/confirm`, { sha256 }, { idempotencyKey });

export const readDocument = (documentId: string, signal?: AbortSignal): Promise<DocumentView> =>
  session.api.get<DocumentView>(
    apiPath`/api/v1/documents/${documentId}`,
    signal === undefined ? {} : { signal },
  );

/** `POST /documents/:id/essay-review` (201 new, 200 the same draft again at no cost; 429 cap; 503 when the feature is off). */
export const requestEssayReview = (
  documentId: string,
  applicationId: string,
  idempotencyKey: string,
): Promise<EssayReviewView> =>
  session.api.post<EssayReviewView>(
    apiPath`/api/v1/documents/${documentId}/essay-review`,
    { application_id: applicationId },
    { idempotencyKey },
  );

/** `POST /vault/upload-links/redeem`: the Telegram deep link's single-use token (it only routes; the caller is already signed in). */
export const redeemUploadLink = (token: string): Promise<{ readonly route: 'VAULT_UPLOAD' }> =>
  session.api.post(apiPath`/api/v1/vault/upload-links/redeem`, { token });
