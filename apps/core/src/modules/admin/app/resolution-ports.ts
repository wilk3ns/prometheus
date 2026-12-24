import type { VaultBlobReaderPort } from '@prometheus/infra-ports';
import type { TxScope } from '@prometheus/db';
import type { AdminRole, ApplicationNoteCode, WaiverReasonCode } from '@prometheus/contracts';

/**
 * The M3 manual-resolution ports (ENG-T6 section 6 M3). The admin plane owns the break-glass grant and the masked view; everything that changes a student's state is a port the
 * OWNING module implements (vault: documents, identity: profile, msg: the thread, apps: applications, commerce: the dispute lock), called INSIDE the transaction the
 * runner opened. A refusal that is a business answer is a VALUE; anything else throws and rolls the whole transaction back with its consumed challenge.
 */

// ---- break-glass (ops.break_glass_grant, owned by admin) ---------------------------------------------------------------------------------------------------
export type GrantTarget =
  | { readonly kind: 'APPLICANT_PII'; readonly applicantId: string }
  | { readonly kind: 'DOCUMENT'; readonly documentId: string };

export interface LiveGrant {
  readonly id: string;
  readonly expiresAt: Date;
}

export interface BreakGlassPort {
  /** The step-up is already consumed in this transaction; the grant row is born with `expires_at = now() + 300 s` and the guard trigger re-proves it. */
  open(
    tx: TxScope,
    input: {
      readonly id: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reason: string;
      readonly target: GrantTarget;
    },
  ): Promise<
    | { readonly kind: 'GRANTED'; readonly grant: LiveGrant; readonly applicantId: string }
    | { readonly kind: 'TARGET_NOT_FOUND' }
  >;
  /** The grant of `adminId` on `target` that is neither revoked nor past its 300 s (DATABASE clock), or `undefined`. */
  live(tx: TxScope, adminId: string, target: GrantTarget): Promise<LiveGrant | undefined>;
}

// ---- the 360 view (a read model) ----------------------------------------------------------------------------------------------------------------------------
export interface Applicant360Facts {
  readonly identity: {
    readonly fullNameLatin: string | null;
    readonly personalEmail: string;
    readonly phoneE164: string | null;
    readonly dob: string | null;
  };
  readonly profile: {
    readonly status: string;
    readonly citizenshipCountry: string | null;
    readonly residenceCountry: string | null;
    readonly preferredLanguage: string;
    readonly preferredChannel: string;
    readonly profileVersion: number;
    /** The guardian/minor notice acknowledgement the profile holds: a correction of a minor's profile re-sends both (the 0020 definer refuses a minor without them). */
    readonly minorNoticeAckAt: Date | null;
    readonly minorNoticeCopySha256: string | null;
    /** The student has a linked Telegram chat (a staff reply can be queued there); the chat id itself is never read. */
    readonly telegramLinked: boolean;
    readonly createdAt: Date;
  };
  readonly applications: ReadonlyArray<{
    readonly id: string;
    readonly programId: string;
    readonly admissionSeason: string;
    readonly status: string;
    readonly officialDeadlineAt: Date | null;
    readonly submittedAt: Date | null;
    readonly checklist: ReadonlyArray<{
      readonly id: string;
      readonly requirementCode: string;
      readonly isMandatory: boolean;
      readonly status: string;
      readonly linkedDocumentId: string | null;
    }>;
  }>;
  readonly documents: ReadonlyArray<{
    readonly id: string;
    readonly documentType: string;
    readonly validationStatus: string;
    readonly reasonCodes: readonly string[];
    readonly mime: string;
    readonly sizeBytes: number;
    readonly createdAt: Date;
    /** GDPR Art. 9 health data (decided by the requirements registry): only the roles of the Art. 9 row policy may act on it. */
    readonly art9: boolean;
  }>;
  readonly thread: {
    readonly humanTakeoverActive: boolean;
    readonly takeoverReasonCode: string | null;
    readonly messages: ReadonlyArray<{
      readonly id: string;
      readonly direction: string;
      readonly channel: string;
      readonly contentScrubbed: string;
      readonly createdAt: Date;
    }>;
  } | null;
}

export interface Applicant360ReadPort {
  /** `undefined` when the applicant does not exist. Raw: the service masks it. */
  read(tx: TxScope, applicantId: string): Promise<Applicant360Facts | undefined>;
}

// ---- documents (vault) ---------------------------------------------------------------------------------------------------------------------------------
export interface DocumentFacts {
  readonly id: string;
  readonly applicantId: string;
  readonly documentType: string;
  readonly validationStatus: string;
  readonly reasonCodes: readonly string[];
  readonly mime: string;
  readonly sizeBytes: number;
  readonly padesPresent: boolean;
  /** Bucket-relative key of the sanitised object, or `null` (a refused document keeps none). */
  readonly cleanKey: string | null;
  /** GDPR Art. 9 health data: withheld from every model, readable by a human only under lock L3. */
  readonly art9: boolean;
}

export type DocumentOverrideOutcome =
  | {
      readonly kind: 'APPLIED';
      readonly status: 'VALIDATED' | 'REJECTED';
      readonly checklistValidated: number;
    }
  | { readonly kind: 'NOT_FOUND' }
  | {
      readonly kind: 'REFUSED';
      readonly code:
        | 'STATE'
        | 'NO_CLEAN_OBJECT'
        | 'ART9_ROLE_FORBIDDEN'
        | 'ART9_BREAK_GLASS_REQUIRED'
        | 'ART9_CONSENT_NOT_ACTIVE';
    };

export interface DocumentOpsPort {
  /** `undefined` when the document does not exist. */
  facts(tx: TxScope, documentId: string): Promise<DocumentFacts | undefined>;
  /** Calls `vault.api_override_document` (the step-up proof, the payload hash and, for an Article 9 document, role + break-glass grant + active consent, all in the database) and, for an approval, links the document to the checklists of its slot. */
  override(
    tx: TxScope,
    input: {
      readonly documentId: string;
      readonly decision: 'APPROVE' | 'REJECT';
      readonly adminId: string;
      readonly challengeSha256: string;
      /** The signed reason: the definer recomputes the step-up payload hash from it. */
      readonly reason: string;
    },
  ): Promise<DocumentOverrideOutcome>;
}

// ---- identity: the profile correction -------------------------------------------------------------------------------------------------------------------
export type ProfileCorrectionOutcome =
  /** `becameMinor`: this very correction moved the student from adult to minor, and the minor notice is theirs to answer again. */
  | { readonly kind: 'CORRECTED'; readonly profileVersion: number; readonly becameMinor: boolean }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly constraint: string };

export interface ProfileCorrectionPort {
  correct(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly applicantId: string;
      readonly dob: string;
      readonly citizenshipCountry: string;
      readonly residenceCountry: string;
      /** The signed text, unparsed: the database recomputes the step-up payload hash from these fields. */
      readonly minorNoticeAckAt: string | null;
      readonly minorNoticeCopySha256: string | null;
      readonly reason: string;
    },
  ): Promise<ProfileCorrectionOutcome>;
}

/** The proof a correction's effects are bound to: the same consumed step-up as the correction itself. */
export interface CorrectionProof {
  readonly adminId: string;
  readonly challengeSha256: string;
  readonly applicantId: string;
}

/** commerce: the locks a correction takes before it writes the profile, and what a correction into a minor does to the student's orders (ENG-T8 M-10). */
export interface MinorOrdersPort {
  /** Takes the commerce mutex and the student's row; false when there is no such student. */
  lockStudent(tx: TxScope, applicantId: string): Promise<boolean>;
  applyToOrders(
    tx: TxScope,
    input: CorrectionProof,
  ): Promise<{ readonly closingOrderIds: readonly string[]; readonly paidOrderIds: readonly string[] }>;
}

/** apps: the unsubmitted applications of the student ask for what a minor owes (ENG-T8 S-3); answers the applications concerned. */
export interface MinorChecklistPort {
  extendForMinor(tx: TxScope, input: CorrectionProof): Promise<readonly string[]>;
}

// ---- msg: a staff reply inside a takeover ------------------------------------------------------------------------------------------------------------
export type HumanMessageOutcome =
  /** `delivery`: the student's linked Telegram chat got a queued push in the same transaction, or the reply is in the web thread only. */
  | { readonly kind: 'SENT'; readonly messageId: string; readonly delivery: 'TELEGRAM_QUEUED' | 'WEB_ONLY' }
  /** The same `client_message_id` again: the message exists. */
  | { readonly kind: 'REPLAY'; readonly messageId: string }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'NO_TAKEOVER' };

export interface HumanMessagePort {
  send(
    tx: TxScope,
    input: {
      readonly applicantId: string;
      readonly adminId: string;
      readonly clientMessageId: string;
      readonly content: string;
    },
  ): Promise<HumanMessageOutcome>;
}

// ---- apps: the four application actions; commerce: the dispute lock ----------------------------------------------------------------------------------
export type ApplicationActionOutcome<T extends object = object> =
  | ({ readonly kind: 'DONE'; readonly fromStatus: string; readonly toStatus: string } & T)
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'WRONG_STATUS'; readonly status: string }
  | { readonly kind: 'REFUSED'; readonly code: string };

export interface ApplicationOpsPort {
  /** `OPS_REVIEW_REQ -> CANCELLED_INELIGIBLE` (compare-and-swap). */
  closeIneligible(tx: TxScope, applicationId: string): Promise<ApplicationActionOutcome>;
  /**
   * Records the submission of an application on the student's behalf (the Stage 6 gates, the same WORM attestation). It requires that the STUDENT started the guided hand-over
   * (`swap_locked_at`: the submission pack was generated): the platform never submits for a student who did not ask for it. T6 interim for `signoff_consent_log` (TC ruling 2026-12-12); the predicate is replaced when the sign-off log lands.
   */
  markSubmitted(
    tx: TxScope,
    input: { readonly applicationId: string; readonly externalApplicationRef: string | undefined },
  ): Promise<
    ApplicationActionOutcome<{ readonly remindersScheduled: boolean; readonly applicantId: string }>
  >;
  /**
   * Re-drives WF-02 on a stuck `PAID_RESOLVING_REQ` or a parked `OPS_REVIEW_REQ` application whose Wiki is servable again: the application returns to `PAID_RESOLVING_REQ` on the next attempt and
   * the WF-21 sweep starts the run. Refusals: `STILL_RESOLVING` (a live run may be working), `WIKI_NOT_ACTIVE`.
   */
  reResolve(
    tx: TxScope,
    applicationId: string,
  ): Promise<ApplicationActionOutcome<{ readonly attempt: number }>>;
  /** Waives one checklist item for a human reason, then recomputes the readiness of its application. */
  waiveItem(
    tx: TxScope,
    input: {
      readonly applicationId: string;
      readonly itemId: string;
      readonly adminId: string;
      readonly reason: WaiverReasonCode;
    },
  ): Promise<
    | { readonly kind: 'WAIVED'; readonly applicationStatus: string }
    | { readonly kind: 'NOT_FOUND' }
    | { readonly kind: 'REFUSED'; readonly code: 'ITEM_ALREADY_FINAL' | 'APPLICATION_NOT_OPEN' }
  >;
  /** The applicant's id of an application (for the audit target and the lock order), or `undefined`. */
  exists(tx: TxScope, applicationId: string): Promise<boolean>;
}

export interface DisputeUnlockPort {
  /**
   * Clears the chargeback activation of the `won` disputes of the application's lineage (ENG-T5 section 0 rule 4: a `won` dispute keeps the lineage swap-locked until this
   * Ops unlock), and refuses when ANY other dispute of the lineage is still open.
   */
  unlock(
    tx: TxScope,
    input: { readonly applicationId: string; readonly adminId: string },
  ): Promise<
    | { readonly kind: 'UNLOCKED'; readonly cleared: number }
    | { readonly kind: 'NOT_FOUND' }
    | { readonly kind: 'REFUSED'; readonly code: 'NOTHING_TO_UNLOCK' | 'DISPUTE_STILL_OPEN' }
  >;
}

/** Everything the M3 routes need from the owning modules, as the composition hands it over in one piece. */
export interface ResolutionPorts {
  readonly view: Applicant360ReadPort;
  readonly documents: DocumentOpsPort;
  /** Composed only where the vault's read-only store user is; the break-glass view answers `download_url: null` without it. */
  readonly documentLinks: VaultBlobReaderPort | undefined;
  readonly profiles: ProfileCorrectionPort;
  readonly minorOrders: MinorOrdersPort;
  readonly minorChecklists: MinorChecklistPort;
  readonly messages: HumanMessagePort;
  readonly applications: ApplicationOpsPort;
  readonly disputes: DisputeUnlockPort;
}

/** The Art. 9 lock (L3) as a role set: the only roles that may read or decide a health document. */
export const ART9_ROLES: readonly AdminRole[] = ['SUPER_ADMIN', 'OPS_MANAGER'];
export type { ApplicationNoteCode };
