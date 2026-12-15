import type { Locale } from '@prometheus/contracts';
import type { LineHandlingClass } from '../../requirements/index.js';

/** One checklist line of an application as the applicant sees it. */
export interface ChecklistLine {
  readonly id: string;
  /** The applicant-level slot group a document of this line is uploaded to (`POST /documents/upload-url`). */
  readonly slot_group_id: string;
  readonly requirement_code: string;
  readonly is_mandatory: boolean;
  readonly status: string;
  readonly constraints: Readonly<Record<string, unknown>>;
  readonly due_at: string | null;
  readonly document: ChecklistDocument | null;
  /** `apps.checklist_item.phase`. */
  readonly phase: string;
  /** How the vault handles the line (decided by the requirement registry): the client never mirrors it. */
  readonly handling: LineHandlingClass;
  /** The newest document of the line's slot in ANY state (a refusal or a park is not lost on reload). */
  readonly latest_document: LatestDocument | null;
}

export interface LatestDocument {
  readonly id: string;
  readonly validation_status: string;
  readonly reason_codes: readonly string[];
  readonly mime: string;
  readonly size_bytes: number;
  readonly created_at: string;
}

export interface ChecklistDocument {
  readonly id: string;
  readonly mime: string;
  readonly size_bytes: number;
  readonly sha256: string | null;
  readonly pades_present: boolean;
  /** Bucket-relative key of the sanitised document in `clean-vault`; the service turns it into a short-lived URL. */
  readonly cleanKey: string | null;
}

export interface ApplicationRecord {
  readonly id: string;
  readonly status: string;
  readonly program_id: string;
  readonly program_name: string;
  readonly university_name: string;
  readonly admission_season: string;
  readonly eligibility_verdict: string | null;
  readonly eligibility_reasons: readonly string[];
  readonly blueprint: unknown;
  readonly citations: readonly unknown[];
  readonly checklist: readonly ChecklistLine[];
  readonly portal_url: string | null;
  readonly sends_email_notifications: boolean;
  readonly swap_locked_at: string | null;
  readonly portal_reminders_enabled: boolean;
  readonly submitted_at: string | null;
  readonly official_deadline_at: string | null;
  readonly decision_outcome: string | null;
}

export interface PackItem {
  readonly requirement_code: string;
  readonly document_id: string;
  readonly mime: string;
  readonly size_bytes: number;
  readonly sha256: string | null;
  readonly pades_present: boolean;
  readonly cleanKey: string;
}

export type PackResult =
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'WRONG_STATUS'; readonly status: string }
  | { readonly kind: 'OPEN_SWAP_DELTA' }
  | { readonly kind: 'CHECKLIST_OPEN'; readonly open: number }
  | {
      readonly kind: 'LOCKED';
      readonly swapLockedAt: Date;
      /** `true` only for the call that set `swap_locked_at`: an idempotent re-lock is `false` (the funnel step is stated once per application). */
      readonly firstLock: boolean;
      readonly items: readonly PackItem[];
    };

/** The checkbox the student ticked (key, text hash, locale): recorded in the WORM attestation. Absent only on the operator plane (the student must have started the hand-over). */
export interface SubmitConfirmationEvidence {
  readonly copyKey: string;
  readonly copySha256: string;
  readonly locale: Locale;
}

export interface SubmitInput {
  readonly externalApplicationRef: string | undefined;
  readonly receiptDocumentId: string | undefined;
  readonly confirmation?: SubmitConfirmationEvidence | undefined;
}

export interface SubmitEvidence {
  readonly clientIp: string | null;
  readonly userAgent: string | null;
}

export type SubmitResult =
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'WRONG_STATUS'; readonly status: string }
  | { readonly kind: 'OPEN_SWAP_DELTA' }
  | { readonly kind: 'CHECKLIST_OPEN'; readonly open: number }
  | { readonly kind: 'RECEIPT_NOT_FOUND' }
  | { readonly kind: 'SUBMITTED'; readonly submittedAt: Date; readonly remindersScheduled: boolean };

export type RemindersResult =
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'UPDATED'; readonly enabled: boolean; readonly scheduled: boolean };

export type DecisionResult =
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'WRONG_STATUS'; readonly status: string }
  | { readonly kind: 'DECIDED'; readonly allTerminal: boolean; readonly purgeAfter: Date | null };

/** Persistence of the Stage 6 guided self-submission (ENG-T5 5.4). Every method is one non-commerce transaction (never L0/L1/L2). */
export interface Stage6Store {
  list(applicantId: string): Promise<readonly ApplicationRecord[]>;
  detail(applicantId: string, applicationId: string): Promise<ApplicationRecord | undefined>;
  lockForPack(applicantId: string, applicationId: string): Promise<PackResult>;
  markSubmitted(
    applicantId: string,
    applicationId: string,
    input: SubmitInput,
    evidence: SubmitEvidence,
  ): Promise<SubmitResult>;
  setReminders(applicantId: string, applicationId: string, enabled: boolean): Promise<RemindersResult>;
  decide(applicantId: string, applicationId: string, outcome: string): Promise<DecisionResult>;
}

/** What the `PORTAL_CHECK_7D` timer handler needs (read + idempotent re-arm). */
export interface PortalCheckPort {
  /** `undefined` when the application is gone (erased). */
  portalCheckState(applicationId: string): Promise<{ readonly wanted: boolean } | undefined>;
  /** Arms reminder `n`; its dedupe key makes a second call a no-op. `true` when THIS call armed it (the handler's once-only marker). */
  rearmPortalCheck(applicationId: string, n: number, from: Date): Promise<boolean>;
}
