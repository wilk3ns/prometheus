import { apiPath } from '@prometheus/api-client';
import { ENTRIES } from '@prometheus/copy/strings';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type {
  CorrectionFlagCode,
  DecisionOutcome,
  MarkSubmittedRequest,
  SubmitConfirmation,
  SwapPaymentRequiredResponse,
  SwapQuoteInputs,
} from '@prometheus/contracts';
import type { CartQuote } from '../matches/api';
import { session } from '../session/app-session';

/**
 * The Stage 5-8 calls of the application workspace (apps/core `modules/apps` Stage 6, `modules/commerce` swap, `modules/vault` handover;
 * all `aud=app`, scoped to the caller, a foreign id is a 404). Responses have no contracts schema except the paid-swap answer
 * (CONTRACT_GAP, hand-back): the types below mirror `Stage6Service`, `PostPaymentService.swap`, `CorrectionService` and `HandoverService`
 * at the branch head. Contracts are imported as types only (no zod in the bundle). Download links are bearer secrets: held in memory for
 * the one click that opens them, never stored, never logged.
 */

export type { CorrectionFlagCode, DecisionOutcome };

/** One file of the Stage 6 submission pack: a `<= 5 min` link to the sanitised document under a portal-safe name. */
export interface PackEntry {
  readonly requirement_code: string;
  readonly document_id: string;
  readonly filename: string;
  readonly mime: string;
  readonly size_bytes: number;
  readonly sha256: string | null;
  readonly pades_present: boolean;
  readonly download_url: string | null;
  readonly download_expires_at: string | null;
}

/** `POST /applications/:id/submission-pack`: sets `swap_locked_at` once (idempotent), then fresh links on every call. */
export interface SubmissionPack {
  readonly application_id: string;
  readonly swap_locked_at: string;
  readonly manifest: readonly PackEntry[];
}

export const submissionPack = (applicationId: string): Promise<SubmissionPack> =>
  session.api.post<SubmissionPack>(
    apiPath`/api/v1/applications/${applicationId}/submission-pack`,
    undefined,
    {
      idempotencyKey: crypto.randomUUID(),
    },
  );

export interface MarkedSubmitted {
  readonly application_id: string;
  readonly status: 'SUBMITTED';
  readonly submitted_at: string;
  readonly portal_check_scheduled: boolean;
}

/** `POST /applications/:id/mark-submitted`: the student's statement that they submitted on the university's portal (WORM record). */
/**
 * ENG-T7 M-Q 6b: the ticked COPY-U1 statement "I submitted on the official portal myself", bound to the text shown (key, its SHA-256 in that
 * language, the language); the server re-derives the hash, refuses without it (422 SUBMISSION_CONFIRMATION_REQUIRED) and records it with the
 * WORM attestation.
 */
export function submitConfirmationFor(shown: UiLocale): SubmitConfirmation {
  const key = 'stage6.pack.confirm_submitted_checkbox';
  const entry = ENTRIES[key];
  if (entry === undefined) throw new Error(`unknown copy key ${key}`);
  return { copy_key: key, copy_sha256: entry.sha256[shown], locale: shown };
}

export const markSubmitted = (
  applicationId: string,
  body: MarkSubmittedRequest,
  idempotencyKey: string,
): Promise<MarkedSubmitted> =>
  session.api.post<MarkedSubmitted>(apiPath`/api/v1/applications/${applicationId}/mark-submitted`, body, {
    idempotencyKey,
  });

/** `PATCH /applications/:id/reminders`: the portal check-in reminders of one submitted application. */
export const setPortalReminders = (
  applicationId: string,
  enabled: boolean,
): Promise<{ readonly portal_reminders_enabled: boolean; readonly portal_check_scheduled: boolean }> =>
  session.api.patch(apiPath`/api/v1/applications/${applicationId}/reminders`, {
    portal_reminders_enabled: enabled,
  });

/** `POST /applications/:id/decision`: the outcome the student reports (the server keeps the first one; replays are idempotent). */
export const reportDecision = (
  applicationId: string,
  outcome: DecisionOutcome,
  idempotencyKey: string,
): Promise<{ readonly status: 'DECISION_RECEIVED'; readonly decision_outcome: DecisionOutcome }> =>
  session.api.post(
    apiPath`/api/v1/applications/${applicationId}/decision`,
    { decision_outcome: outcome },
    { idempotencyKey },
  );

/** FO-T6-2: a corrected document for a submitted one (`CorrectionView`). */
export interface Correction {
  readonly id: string;
  readonly checklist_item_id: string;
  readonly source: 'STUDENT' | 'STAFF';
  readonly flag_code: CorrectionFlagCode;
  readonly status: 'OPEN' | 'VERIFIED' | 'DECLINED' | 'EXPIRED' | 'CLOSED';
  readonly created_at: string;
  readonly expires_at: string;
  readonly resolved_at: string | null;
}

export const listCorrections = (
  applicationId: string,
  signal?: AbortSignal,
): Promise<readonly Correction[]> =>
  session.api
    .get<{ corrections: readonly Correction[] }>(
      apiPath`/api/v1/applications/${applicationId}/corrections`,
      signal === undefined ? {} : { signal },
    )
    .then((body) => body.corrections);

export const openCorrection = (
  applicationId: string,
  itemId: string,
  flag: CorrectionFlagCode,
): Promise<Correction> =>
  session.api.post<Correction>(
    apiPath`/api/v1/applications/${applicationId}/checklist/${itemId}/corrections`,
    { flag_code: flag },
    { idempotencyKey: crypto.randomUUID() },
  );

export const declineCorrection = (
  applicationId: string,
  itemId: string,
  correctionId: string,
): Promise<{ readonly status: 'DECLINED' }> =>
  session.api.post(
    apiPath`/api/v1/applications/${applicationId}/checklist/${itemId}/corrections/${correctionId}/decline`,
    undefined,
    { idempotencyKey: crypto.randomUUID() },
  );

/** `POST /applications/:id/swap`: done at once (equal tier, downgrade, waived sub-EUR-0.50 upgrade) or a paid upgrade to quote first. */
export type SwapAnswer =
  | {
      readonly result: 'SWAPPED';
      readonly swap_kind: 'EQUAL' | 'DOWNGRADE' | 'UPGRADE_WAIVED' | (string & {});
      readonly closed_application_id: string;
      readonly application_id: string;
      readonly order_item_id: string;
      readonly new_price_eur_cents: number;
      readonly swap_credit_eur_cents: number;
    }
  | SwapPaymentRequiredResponse;

export const requestSwap = (
  applicationId: string,
  target: { readonly program_id: string; readonly admission_season: string },
  idempotencyKey: string,
): Promise<SwapAnswer> =>
  session.api.post<SwapAnswer>(
    apiPath`/api/v1/applications/${applicationId}/swap`,
    { new_program_id: target.program_id, admission_season: target.admission_season },
    { idempotencyKey },
  );

/** The paid upgrade's quote: `swap_quote_inputs` posted back verbatim (TECH_CONSULT-10 Q1); the server prices the difference. */
export const quoteSwapDelta = (inputs: SwapQuoteInputs): Promise<CartQuote> =>
  session.api.post<CartQuote>(apiPath`/api/v1/cart/quote`, inputs, { idempotencyKey: crypto.randomUUID() });

/** `POST /handover/archive` (Stage 8): a ZIP of the student's sanitised documents, blueprints and receipts behind a `<= 5 min` link. */
export interface HandoverArchive {
  readonly export_id: string;
  readonly download_url: string;
  /** Seconds the download link stays valid (`HANDOVER_LINK_TTL_SECONDS`). */
  readonly expires_in: number;
  readonly size_bytes: number;
  readonly entries: number;
  /** When the archive object itself is erased (<= 24 h, never past a contained document's purge). */
  readonly archive_expires_at: string;
}

export const createHandoverArchive = (): Promise<HandoverArchive> =>
  session.api.post<HandoverArchive>(apiPath`/api/v1/handover/archive`, undefined);
