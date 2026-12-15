import { apiPath } from '@prometheus/api-client';
import type {
  ApplicationRead,
  Art9Consent,
  ChecklistLineRead,
  ChecklistPhase,
  DocumentMime,
  DocumentView,
  EssayReviewView,
  LatestDocument,
  LinkedDocument,
  UploadUrlResponse,
  ValidationStatus,
} from '@prometheus/contracts';
import { session } from '../session/app-session';

/**
 * The Stage 4 calls of the application workspace (apps/core `modules/apps` + `modules/vault` + `modules/msg` http routes, all `aud=app`,
 * scoped to the caller). Every answer is the contracts' own type (`ApplicationsResponse`, the vault DTOs; ENG-T7 M-Q item 8), types only:
 * no zod in the bundle. Nothing here is stored: upload and download URLs are bearer secrets held in memory for one action.
 */

export type {
  Art9Consent,
  DocumentMime,
  DocumentView,
  EssayReviewView,
  LatestDocument,
  UploadUrlResponse,
  ValidationStatus,
};

export type Application = ApplicationRead;
export type ApplicationStatus = ApplicationRead['status'];
export type ChecklistLine = ChecklistLineRead;
export type ChecklistStatus = ChecklistLineRead['status'];
export type ChecklistDocument = LinkedDocument;
export type DocumentPhase = ChecklistPhase;

/** A citation of the compiled blueprint, as the server stores it (`citations` is `unknown[]` in the contract: narrowed, never trusted). */
export interface Citation {
  readonly field_path: string;
  readonly source_url: string;
  readonly retrieved_at: string | null;
  readonly verbatim_quote: string | null;
}

export const isCitation = (c: unknown): c is Citation =>
  typeof c === 'object' &&
  c !== null &&
  typeof (c as Record<string, unknown>)['field_path'] === 'string' &&
  typeof (c as Record<string, unknown>)['source_url'] === 'string';

export const listApplications = (signal?: AbortSignal): Promise<readonly Application[]> =>
  session.api
    .get<{ applications: readonly Application[] }>(
      apiPath`/api/v1/applications`,
      signal === undefined ? {} : { signal },
    )
    .then((body) => body.applications);

/** `POST /documents/upload-url` (201): a `<= 5 min` presigned PUT into quarantine, type and size signed into it. */
export const requestUploadUrl = (
  body: {
    readonly slot_group_id: string;
    readonly size_bytes: number;
    readonly mime: DocumentMime;
    /** Only for a line the server classifies HEALTH (R4c H-3): the consent the student ticked, bound to the text shown. */
    readonly art9_consent?: Art9Consent;
  },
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
