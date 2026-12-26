import { apiPath, type ApiPath } from '@prometheus/api-client';
import type { AdminApplicantOrdersResponse } from '@prometheus/contracts';
import { infiniteQueryOptions, queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';

/**
 * Module 3 reads and writes as the ops-api serves them (apps/core/src/modules/admin `directory-service.ts` APPLICANTS_LIST,
 * `break-glass-service.ts` APPLICANT_360 / the two break-glass openings / DOCUMENT_BREAK_GLASS_GET, `manual-resolution-services.ts`,
 * `takeover-service.ts`). Shapes mirror the services field for field (CONTRACT_GAP C-1: the admin answers are not contracts schemas yet).
 *
 * PII rule of this module: every identity the list and the 360 view carry is MASKED by the server unless the caller holds a live break-glass
 * grant on that applicant (lock L3). A revealed answer is held only while its view is mounted: its query has no cache life after the view
 * (`gcTime: 0`), is never refetched behind the operator's back (each read is an audited `APPLICANT_360_VIEWED` row), is re-read the moment
 * the grant ends (the server masks it again), and the whole cache is dropped at sign-out and idle expiry (main.tsx `onSessionEnd`).
 */

/** The closed lists of the M3 bodies, copied out of the zod contracts (kept out of the bundle); `test/mc4.test.tsx` pins them equal. */
export const TAKEOVER_REASON_CODES = [
  'STUDENT_REQUEST',
  'COUNSELOR_ESCALATION',
  'SAFETY_REVIEW',
  'DOCUMENT_ISSUE',
  'PAYMENT_ISSUE',
] as const;
export type TakeoverReasonCode = (typeof TAKEOVER_REASON_CODES)[number];

export const APPLICATION_NOTE_CODES = [
  'STUDENT_REQUEST',
  'STUDENT_CONFIRMED_ON_PORTAL',
  'INELIGIBLE_CONFIRMED',
  'DISPUTE_WON_CONFIRMED',
  'OTHER_SEE_TICKET',
] as const;
export type ApplicationNoteCode = (typeof APPLICATION_NOTE_CODES)[number];

export const WAIVER_REASON_CODES = [
  'NOT_REQUIRED_FOR_PROGRAM',
  'PROVIDED_OFFLINE',
  'ISSUED_ON_ARRIVAL',
  'SCHOOL_WAIVED',
  'OTHER_SEE_TICKET',
] as const;
export type WaiverReasonCode = (typeof WAIVER_REASON_CODES)[number];

export const APPLICANT_MESSAGE_MAX_CHARS = 2000;
/** The break-glass reason minimum of the contracts (`BreakGlassReason`: 20..500, no control characters). */
export const BREAK_GLASS_REASON_MIN = 20;
/** docs/08: a grant lives 300 s and is never extended. */
export const BREAK_GLASS_TTL_SECONDS = 300;

/** The applicant statuses of `identity.applicant` (its CHECK), the directory's status filter. */
export const APPLICANT_STATUSES = [
  'PROFILE_INCOMPLETE',
  'INTAKE_IN_PROGRESS',
  'PROFILE_READY',
  'ACTIVE_APPLICANT',
  'OFFBOARDED',
] as const;
export type ApplicantStatus = (typeof APPLICANT_STATUSES)[number];

/** Server constants of the directory search (`directory-service.ts`). */
export const NAME_PREFIX_MIN_CHARS = 3;
export const APPLICANT_PAGE = 25;

export interface ApplicantRow {
  readonly applicant_id: string;
  /** Masked by the server (`E*** A*****`), `null` before the profile names one. */
  readonly name: string | null;
  /** Masked by the server (`e***@e******.com`). */
  readonly email: string;
  readonly status: string;
  readonly citizenship_country: string | null;
  readonly residence_country: string | null;
  readonly preferred_language: string;
  readonly profile_completed: boolean;
  readonly applications_count: number;
  readonly created_at: string;
}

export interface ApplicantsPage {
  readonly applicants: readonly ApplicantRow[];
  readonly next_cursor: string | null;
}

export interface ChecklistItem {
  readonly id: string;
  readonly requirement_code: string;
  readonly is_mandatory: boolean;
  readonly status: string;
  readonly linked_document_id: string | null;
}

export interface Application360 {
  readonly id: string;
  readonly program_id: string;
  readonly admission_season: string;
  readonly status: string;
  readonly official_deadline_at: string | null;
  readonly submitted_at: string | null;
  readonly checklist: readonly ChecklistItem[];
}

export interface Document360 {
  readonly id: string;
  readonly document_type: string;
  readonly validation_status: string;
  readonly reason_codes: readonly string[];
  readonly mime: string;
  readonly size_bytes: number;
  readonly created_at: string;
  /** R7 N-7 (builder, pending): a GDPR Art. 9 document; "Decide…" is offered on it only to a role that may view it. */
  readonly art9?: boolean;
}

export interface ThreadMessage {
  readonly id: string;
  readonly direction: string;
  readonly channel: string;
  /** Scrubbed by the msg module before it is stored. */
  readonly content: string;
  readonly created_at: string;
}

export interface Applicant360 {
  readonly applicant_id: string;
  readonly masked: boolean;
  /** Present exactly when unmasked: the end of the caller's live grant (database clock). */
  readonly grant_expires_at?: string;
  /** M-14 (builder, pending): the grant's remaining time on the DB clock; the client takes min(its own estimate, this) when present. */
  readonly grant_remaining_ms?: number;
  readonly identity: {
    readonly full_name: string | null;
    readonly email: string | null;
    readonly phone: string | null;
    readonly date_of_birth: string | null;
  };
  readonly profile: {
    readonly status: string;
    readonly citizenship_country: string | null;
    readonly residence_country: string | null;
    readonly preferred_language: string;
    readonly preferred_channel: string;
    readonly profile_version: number;
    /** The student's own acknowledgement of the COPY-U1 minor notice (when and of which text), or null: carried, never minted. */
    readonly minor_notice_ack_at: string | null;
    readonly minor_notice_copy_sha256: string | null;
    /** Is a Telegram chat linked (R7 M-2): where a staff reply goes. */
    readonly telegram_linked: boolean;
    readonly created_at: string;
  };
  readonly applications: readonly Application360[];
  readonly documents: readonly Document360[];
  readonly thread: {
    readonly human_takeover_active: boolean;
    readonly takeover_reason_code: string | null;
    readonly messages: readonly ThreadMessage[];
  } | null;
}

export interface GrantAnswer {
  readonly grant_id: string;
  readonly expires_at: string;
  readonly ttl_seconds: number;
}

export interface DocumentBreakGlass {
  readonly document_id: string;
  readonly applicant_id: string;
  readonly document_type: string;
  readonly validation_status: string;
  readonly reason_codes: readonly string[];
  readonly mime: string;
  readonly size_bytes: number;
  readonly pades_present: boolean;
  readonly art9: boolean;
  readonly grant_expires_at: string;
  /** A short-lived read link (TTL <= the grant's remaining seconds), `null` where no blob store is composed or the document kept no clean object. */
  readonly download_url: string | null;
}

/** Every key of the M3 cache starts with this, so a sign-out or a mutation can drop the whole module at once. */
export const M3_KEY = 'm3' as const;

export type DirectoryFilter =
  | { readonly kind: 'ALL'; readonly status: ApplicantStatus | 'ANY' }
  | { readonly kind: 'SEARCH'; readonly q: string };

/** The GET list (no search term ever travels in a URL: R7 H-2): the status filter and the cursor only. */
export function applicantsPath(status: ApplicantStatus | 'ANY', cursor: string | null): ApiPath {
  const n = APPLICANT_PAGE;
  if (status === 'ANY')
    return cursor === null
      ? apiPath`/api/v1/admin/applicants?limit=${n}`
      : apiPath`/api/v1/admin/applicants?limit=${n}&cursor=${cursor}`;
  return cursor === null
    ? apiPath`/api/v1/admin/applicants?limit=${n}&status=${status}`
    : apiPath`/api/v1/admin/applicants?limit=${n}&status=${status}&cursor=${cursor}`;
}

/**
 * One page: the masked list by GET, or a SEARCH by `POST /applicants/search` with the typed term in the BODY (393d7c4, R7 H-2: a name or an
 * e-mail in a URL reaches access logs and proxies). A read, so no Idempotency-Key; the browser adds the exact Origin.
 */
export function fetchApplicants(
  filter: DirectoryFilter,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<ApplicantsPage> {
  if (filter.kind === 'SEARCH')
    return api.post<ApplicantsPage>(
      apiPath`/api/v1/admin/applicants/search`,
      { q: filter.q, limit: APPLICANT_PAGE, ...(cursor === null ? {} : { cursor }) },
      signal === undefined ? {} : { signal },
    );
  return api.get<ApplicantsPage>(
    applicantsPath(filter.status, cursor),
    signal === undefined ? {} : { signal },
  );
}

/**
 * One page of the directory. The typed search is part of the key while the list is shown and leaves no trace after it (`gcTime: 0`): an
 * e-mail an operator typed is never kept in memory beyond the screen that asked for it (nor in the URL: the route carries no query).
 */
export const applicantsQuery = (filter: DirectoryFilter) =>
  infiniteQueryOptions({
    queryKey: [M3_KEY, 'directory', filter] as const,
    queryFn: ({ signal, pageParam }) => fetchApplicants(filter, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: ApplicantsPage) => last.next_cursor,
    gcTime: 0,
    // every read is an audited APPLICANT_DIRECTORY_SEARCHED row: only the operator's own action reads again
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/** The 360 view: audited on every read, so read on demand only; no cache life beyond its view (`gcTime: 0`). */
export const applicant360Query = (applicantId: string) =>
  queryOptions({
    queryKey: [M3_KEY, '360', applicantId] as const,
    queryFn: ({ signal }) =>
      api.get<Applicant360>(apiPath`/api/v1/admin/applicants/${applicantId}/360`, { signal }),
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/** ENG-T8 H-11: the student's orders as support may read them (bought, paid, refunded). Audited on every read, so read on demand only. */
export const applicantOrdersQuery = (applicantId: string) =>
  queryOptions({
    queryKey: [M3_KEY, 'orders', applicantId] as const,
    queryFn: ({ signal }) =>
      api.get<AdminApplicantOrdersResponse>(apiPath`/api/v1/admin/applicants/${applicantId}/orders`, {
        signal,
      }),
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/** The document under a live grant (the server refuses it without one, `BREAK_GLASS_REQUIRED`). */
export const documentQuery = (documentId: string) =>
  queryOptions({
    queryKey: [M3_KEY, 'document', documentId] as const,
    queryFn: ({ signal }) =>
      api.get<DocumentBreakGlass>(apiPath`/api/v1/admin/documents/${documentId}/break-glass`, { signal }),
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

/** What a directory search box may send (the server's own rule, so a doomed request is not made): an id, an e-mail, or a name prefix of 3+. */
export function searchError(text: string): string | null {
  const q = text.trim();
  if (q === '') return 'Type an applicant id, an exact e-mail, or the first 3 letters of a name.';
  if (q.length > 64) return 'A search is at most 64 characters.';
  if (!q.includes('@') && q.length < NAME_PREFIX_MIN_CHARS)
    return `A name search needs at least ${String(NAME_PREFIX_MIN_CHARS)} characters (the start of the name).`;
  return null;
}

/** The break-glass reason rule of the contracts (20..500 characters, no control characters). */
export function breakGlassReasonError(text: string): string | null {
  const t = text.trim();
  if (t.length < BREAK_GLASS_REASON_MIN)
    return `Please enter at least ${String(BREAK_GLASS_REASON_MIN)} characters of reason.`;
  if (t.length > 500) return 'A reason is at most 500 characters.';
  for (const ch of t) {
    const p = ch.codePointAt(0) ?? 0;
    if (p < 0x20 || p === 0x7f) return 'A reason cannot contain control characters.';
  }
  return null;
}

/** Seconds left of a grant at `now` (never negative). */
export const secondsLeft = (iso: string, now: number): number =>
  Math.max(0, Math.ceil((Date.parse(iso) - now) / 1000));

/** The application actions the server offers, by status (the server re-checks each one as a compare-and-swap and answers its refusal). */
export type ApplicationAction =
  'resolve-ops-review' | 're-resolve' | 'unlock-dispute-swap' | 'mark-submitted';

export function applicationActions(status: string): readonly ApplicationAction[] {
  const out: ApplicationAction[] = [];
  if (status === 'OPS_REVIEW_REQ') out.push('resolve-ops-review', 're-resolve');
  if (status === 'PAID_RESOLVING_REQ') out.push('re-resolve');
  if (status === 'COLLECTING_DOCS' || status === 'READY_TO_SUBMIT') out.push('mark-submitted');
  // a won dispute keeps the lineage swap-locked whatever the status; only the server knows whether one exists (it answers NOTHING_TO_UNLOCK)
  if (!['SWAPPED_CLOSED', 'CANCELLED_INELIGIBLE', 'EXPIRED_MISSED_DEADLINE'].includes(status))
    out.push('unlock-dispute-swap');
  return out;
}

/** A checklist item may be waived while its application is open and the item is not final (the server's rule, `waiveItem`). */
export const canWaive = (applicationStatus: string, itemStatus: string): boolean =>
  (applicationStatus === 'COLLECTING_DOCS' || applicationStatus === 'READY_TO_SUBMIT') &&
  itemStatus !== 'VALIDATED' &&
  itemStatus !== 'WAIVED';

export interface ApplicationActionAnswer {
  readonly application_id: string;
  readonly status?: string;
  readonly attempt?: number;
  readonly cleared?: number;
  readonly portal_check_scheduled?: boolean;
}

export function runApplicationAction(
  applicationId: string,
  action: ApplicationAction,
  note: ApplicationNoteCode,
  externalRef: string,
  key: string,
): Promise<ApplicationActionAnswer> {
  const opts = { idempotencyKey: key };
  switch (action) {
    case 'resolve-ops-review':
      return api.post<ApplicationActionAnswer>(
        apiPath`/api/v1/admin/applications/${applicationId}/resolve-ops-review`,
        { decision: 'CLOSE_INELIGIBLE', note_code: note },
        opts,
      );
    case 're-resolve':
      return api.post<ApplicationActionAnswer>(
        apiPath`/api/v1/admin/applications/${applicationId}/re-resolve`,
        { note_code: note },
        opts,
      );
    case 'unlock-dispute-swap':
      return api.post<ApplicationActionAnswer>(
        apiPath`/api/v1/admin/applications/${applicationId}/unlock-dispute-swap`,
        { note_code: note },
        opts,
      );
    case 'mark-submitted': {
      const ref = externalRef.trim();
      return api.post<ApplicationActionAnswer>(
        apiPath`/api/v1/admin/applications/${applicationId}/mark-submitted`,
        ref === '' ? { note_code: note } : { external_application_ref: ref, note_code: note },
        opts,
      );
    }
  }
}

export function waiveChecklistItem(
  applicationId: string,
  itemId: string,
  code: WaiverReasonCode,
  key: string,
): Promise<{ readonly item_id: string; readonly application_status: string }> {
  return api.post(
    apiPath`/api/v1/admin/applications/${applicationId}/checklist/${itemId}/waive`,
    { waiver_code: code },
    { idempotencyKey: key },
  );
}

export function sendMessage(
  applicantId: string,
  clientMessageId: string,
  content: string,
  key: string,
): Promise<{
  readonly message_id: string;
  readonly replay: boolean;
  readonly delivery: 'TELEGRAM_QUEUED' | 'WEB_ONLY' | null;
}> {
  return api.post(
    apiPath`/api/v1/admin/applicants/${applicantId}/messages`,
    { client_message_id: clientMessageId, content },
    { idempotencyKey: key },
  );
}

/** ISO-3166 alpha-2 as the profile correction signs it. */
export const COUNTRY = /^[A-Z]{2}$/;
/** `YYYY-MM-DD` that is a real calendar day. */
export function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * R7 N-6: the staff reply being drafted, per applicant, for this session only (cleared at session end): leaving the student and coming
 * back keeps the text and its `client_message_id`; the id belongs to the TRIMMED text (the content sent), so a whitespace edit is the same
 * message and a retry is never a duplicate.
 */
const replyDrafts = new Map<string, { readonly text: string; readonly id: string }>();
export function replyDraft(
  applicantId: string,
  fresh: () => string,
): { readonly text: string; readonly id: string } {
  return replyDrafts.get(applicantId) ?? { text: '', id: fresh() };
}
export function editReplyDraft(
  applicantId: string,
  text: string,
  fresh: () => string,
): { readonly text: string; readonly id: string } {
  const known = replyDraft(applicantId, fresh);
  const next = { text, id: text.trim() === known.text.trim() ? known.id : fresh() };
  replyDrafts.set(applicantId, next);
  return next;
}
export function sentReplyDraft(applicantId: string): void {
  replyDrafts.delete(applicantId);
}
export function resetReplyDrafts(): void {
  replyDrafts.clear();
}
