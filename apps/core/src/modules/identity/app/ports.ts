import type { ConsentKind, Locale, OidcProvider } from '@prometheus/contracts';
import type { ReuseCause } from '../domain/refresh-grace.js';
import type { TxScope } from '@prometheus/db';
import type { ConsentToRecord } from '../domain/profile-completion.js';

/** Persistence ports of the identity module (implemented in ../infra over the app_core connection). */

export interface ApplicantRow {
  readonly id: string;
  readonly fullNameLatin: string | null;
  readonly personalEmail: string;
  readonly emailVerifiedAt: Date | null;
  readonly googleSub: string | null;
  readonly appleSub: string | null;
  readonly identityAnchorHmac: string;
  readonly phoneE164: string | null;
  readonly dob: string | null;
  readonly citizenshipCountry: string | null;
  readonly residenceCountry: string | null;
  readonly profileCompletedAt: Date | null;
  readonly minorNoticeAckAt: Date | null;
  readonly preferredChannel: 'EMAIL' | 'TELEGRAM' | 'WHATSAPP';
  readonly preferredLanguage: Locale;
  readonly status: string;
  readonly profileVersion: number;
  readonly attribution: Readonly<Record<string, unknown>>;
}

export interface NewApplicant {
  readonly id: string;
  readonly personalEmail: string;
  readonly emailCanonicalHmac: string;
  readonly identityAnchorHmac: string;
  readonly emailVerifiedAt: Date | null;
  readonly googleSub: string | null;
  readonly appleSub: string | null;
  readonly preferredLanguage: Locale;
  readonly fullNameLatin: string | null;
}

export interface OtpChallenge {
  readonly id: string;
  readonly emailCanonicalHmac: string;
  readonly emailRaw: string;
  readonly preferredLanguage: Locale;
  readonly codeHash: string;
  readonly attempts: number;
  readonly expiresAt: Date;
}

/** The client facts a grace compares against the family head. */
export interface ClientFingerprint {
  readonly ipHash: string | null;
  readonly userAgentSummary: string | null;
}

export interface NewSession {
  readonly id: string;
  readonly applicantId: string;
  readonly familyId: string;
  readonly refreshTokenSha256: string;
  readonly ipHash: string | null;
  readonly userAgentSummary: string | null;
  readonly expiresAt: Date;
}

/** A rotation that was a grace (ADR-S-T7-24): the ids and the delay, never a token or a hash. */
export interface GraceUse {
  readonly predecessorId: string;
  readonly supersededHeadId: string;
  readonly deltaMs: number;
}

export type RotateOutcome =
  | {
      readonly kind: 'ROTATED';
      readonly applicantId: string;
      readonly familyId: string;
      readonly grace?: GraceUse;
    }
  | { readonly kind: 'REUSE_DETECTED'; readonly familyId: string; readonly cause: ReuseCause }
  | { readonly kind: 'INVALID' };

export interface SessionSummary {
  readonly id: string;
  readonly familyId: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly userAgentSummary: string | null;
}

/** What the auth middleware needs per request (one query): the live session + the applicant's gate state. */
export interface AuthState {
  readonly applicantId: string;
  readonly sessionId: string;
  readonly familyId: string;
  readonly profileCompletedAt: Date | null;
}

export interface CompletionWrite {
  readonly applicantId: string;
  readonly fullNameLatin: string;
  readonly dob: string;
  readonly citizenshipCountry: string;
  readonly residenceCountry: string;
  readonly preferredLanguage: Locale;
  readonly minorNoticeCopySha256: string | null;
  readonly consents: readonly ConsentToRecord[];
}

export interface ConsentRecordWrite {
  readonly kind: ConsentKind;
  readonly granted: boolean;
  readonly copyKey: string;
  readonly copySha256: string;
  readonly locale: Locale;
}

export interface ProfilePatch {
  readonly fullNameLatin?: string;
  readonly phoneE164?: string | null;
  readonly preferredLanguage?: Locale;
  readonly preferredChannel?: 'EMAIL' | 'TELEGRAM' | 'WHATSAPP';
}

export interface IdentityStore {
  // ---- OIDC nonces ----
  insertNonce(nonceSha256: string, provider: OidcProvider, expiresAt: Date): Promise<void>;
  /** Atomically consumes an unexpired, unconsumed nonce of `provider`; false on replay / unknown / expired. */
  consumeNonce(nonceSha256: string, provider: OidcProvider): Promise<boolean>;

  // ---- applicants ----
  findApplicant(id: string): Promise<ApplicantRow | undefined>;
  findApplicantBySub(provider: OidcProvider, subject: string): Promise<ApplicantRow | undefined>;
  findApplicantByEmailHmac(emailCanonicalHmac: string): Promise<ApplicantRow | undefined>;
  /** Inserts; returns false on a unique conflict (email / sub / anchor already taken). */
  insertApplicant(applicant: NewApplicant): Promise<boolean>;
  /** Sets `google_sub` / `apple_sub` only when still NULL; the identity anchor is never touched. */
  linkSubject(applicantId: string, provider: OidcProvider, subject: string): Promise<boolean>;
  markEmailVerified(applicantId: string): Promise<void>;
  /** HIGH-2: clears google_sub / apple_sub and revokes every session family of the applicant. */
  unlinkSubjectsAndRevokeSessions(applicantId: string): Promise<void>;
  /** TTL purge (HIGH-4 / MEDIUM-4): consumed or expired challenges / nonces (> 1 h) and expired idempotency rows. */
  purgeExpiredCredentials(): Promise<{ challenges: number; nonces: number; idempotency: number }>;
  touchLogin(applicantId: string): Promise<void>;

  // ---- email OTP / magic link ----
  /** Consumes any unconsumed challenge for the email, then inserts the new one (one transaction). */
  replaceChallenge(
    challenge: OtpChallenge & { readonly magicTokenSha256: string; readonly ipHash: string },
  ): Promise<void>;
  findActiveChallenge(emailCanonicalHmac: string): Promise<OtpChallenge | undefined>;
  /** Counts one attempt if the challenge is alive and below the cap; returns the new count, or undefined. */
  registerAttempt(challengeId: string, maxAttempts: number): Promise<number | undefined>;
  /** Single-use consumption; false if it was already consumed. */
  consumeChallenge(challengeId: string): Promise<boolean>;
  /** Consumes the alive challenge carrying this magic token (single use); returns it, or undefined. */
  consumeMagicToken(magicTokenSha256: string): Promise<OtpChallenge | undefined>;

  // ---- sessions ----
  insertSession(session: NewSession): Promise<void>;
  /** Rotation with reuse detection: a replaced or revoked token revokes its whole family. */
  rotateSession(
    refreshTokenSha256: string,
    next: Omit<NewSession, 'applicantId' | 'familyId'>,
  ): Promise<RotateOutcome>;
  /** Read-only: is this refresh token what a refresh would rotate: the CURRENT unrevoked unexpired token, or a grace-eligible predecessor of it (for the same client)? Never revokes, even for a reused token. */
  hasLiveSession(refreshTokenSha256: string, client: ClientFingerprint): Promise<boolean>;
  revokeFamilyByRefreshToken(refreshTokenSha256: string, reason: string): Promise<void>;
  revokeFamily(applicantId: string, sessionId: string, reason: string): Promise<boolean>;
  listActiveSessions(applicantId: string): Promise<SessionSummary[]>;
  findAuthState(applicantId: string, sessionId: string): Promise<AuthState | undefined>;

  // ---- profile / consents ----
  /** One SERIALIZABLE transaction; false when the profile was already completed. */
  completeProfile(write: CompletionWrite): Promise<boolean>;
  updateProfile(applicantId: string, patch: ProfilePatch): Promise<ApplicantRow | undefined>;
  /**
   * Appends the records of one request, all or none. False (and no record) when one of them GRANTS while the minor notice of this person is unanswered (ENG-T8 D-5): an ops correction withdrew the
   * marketing consents of a student who turned out to be a minor, and they are not given again before the notice is. A withdrawal is always accepted.
   */
  appendConsents(applicantId: string, records: readonly ConsentRecordWrite[]): Promise<boolean>;
  /** The student's answer to a pending minor notice and its `MINOR_NOTICE` consent record, in one transaction; false (and no record) when nothing was pending. */
  acknowledgeMinorNotice(applicantId: string, record: ConsentRecordWrite): Promise<boolean>;
  /** The analytics switch (`analytics_opt_out`): the person's own flag, written only here; the telemetry engine reads it. False when the applicant is gone. */
  setAnalyticsOptOut(applicantId: string, optOut: boolean): Promise<boolean>;
  /** Latest consent record of `kind` (append-only history; the newest decides). */
  latestConsent(applicantId: string, kind: ConsentKind): Promise<{ readonly granted: boolean } | undefined>;
  setTelegramLink(applicantId: string, tokenSha256: string, expiresAt: Date): Promise<void>;
  /** When the account's Telegram chat was linked; null when it is not (undefined: no such account). */
  telegramLinkedAt(applicantId: string): Promise<Date | null | undefined>;
  /** Unlinks the chat and voids any unredeemed link token; true when a chat was linked. */
  clearTelegramLink(applicantId: string): Promise<boolean>;

  // ---- U-2 ----
  /**
   * Identity's part of the erasure, run INSIDE the caller's transaction (commerce D3b owns the transaction and its locks):
   * purge the applicant's OTP challenges (no FK: matched by email HMAC, HIGH-4), then
   * `SELECT identity.delete_account_cascade($id)` (SECURITY DEFINER, S1); true when a row was deleted.
   */
  eraseIn(tx: TxScope, applicantId: string): Promise<boolean>;
  /**
   * U-T4-1: applicants whose erasure request is PAUSED (`first_deletion_requested_at` set: the GDPR Art. 12(3) clock is
   * running), oldest first (keyset order: request time truncated to the millisecond a `Date` cursor can carry, then id), the
   * page after `after`; every request is returned exactly once per walk. Scans `idx_applicant_pending_deletion` (the paused set is small).
   */
  listPendingDeletion(limit: number, after?: PendingDeletion): Promise<PendingDeletion[]>;
  /** The person's own switches and the erasure clock (`GET /me`); `undefined` when the applicant is gone. */
  accountState(applicantId: string): Promise<AccountState | undefined>;
  /** U-T4-1 escape hatch: withdraws the request (`deletion_requested_at` and `first_deletion_requested_at` -> NULL); false when none was pending. */
  cancelDeletion(applicantId: string): Promise<boolean>;
}

export type IdempotencyBegin =
  | { readonly kind: 'NEW' }
  | { readonly kind: 'REPLAY'; readonly status: number; readonly body: unknown }
  | { readonly kind: 'MISMATCH' }
  | { readonly kind: 'IN_PROGRESS' };

export interface IdempotencyStore {
  begin(applicantId: string, route: string, key: string, requestSha256: string): Promise<IdempotencyBegin>;
  finish(applicantId: string, route: string, key: string, status: number, body: unknown): Promise<void>;
  abandon(applicantId: string, route: string, key: string): Promise<void>;
}

/** Hooks run by U-2 before the cascade (e.g. vendor voice recordings now, vault blobs in T5). */
export interface AccountCleanupHook {
  readonly name: string;
  run(applicantId: string): Promise<void>;
}

/**
 * A module that owns personal data identity must not know about (e.g. the e-mail outbox's sealed addresses) and that has to act INSIDE the
 * erasure transaction, BEFORE the account cascade (TC-26 section 1). Runs under the eraser's locks; a failure rolls the erasure back.
 */
export interface ErasureParticipant {
  readonly name: string;
  runIn(tx: TxScope, applicantId: string): Promise<void>;
}

/** What `GET /me` reads beyond the profile: the analytics flag and when an erasure was first requested (null: none pending). */
export interface AccountState {
  readonly analyticsOptOut: boolean;
  readonly deletionRequestedAt: Date | null;
  /** An ops correction made the student a minor and the notice is not answered yet (ENG-T8 M-10). */
  readonly minorReackRequired: boolean;
}

/** An erasure request paused by a D3a block: the GDPR Art. 12(3) clock started at `firstRequestedAt`. */
export interface PendingDeletion {
  readonly applicantId: string;
  readonly firstRequestedAt: Date;
}

/**
 * Runs AFTER the erasure committed (U-2, ENG-T5 H5): modules that own blobs outside the database (the vault) learn that
 * rows they own were erased and drain their transactional outbox. Identity stays vault-agnostic: it only knows this seam.
 * A listener failure never undoes the erasure (the listener's own sweep is the backstop).
 */
export interface AfterErasureListener {
  readonly name: string;
  run(applicantId: string): Promise<void>;
}

/**
 * The payment side of U-2 (implemented by commerce, wired in the composition root). Identity owns the sequence
 * `prepare -> cleanup hooks -> finalize`:
 *  - `prepare` (D1, quotes, D2, D3a) may refuse with a typed error BEFORE any destructive hook ran;
 *  - `finalize` (D3b) opens the commerce transaction, takes the locks (`L0 -> L1 FOR UPDATE -> every order`), re-verifies
 *    the preconditions under them, erases commerce data and then calls `erase` (identity's statements) inside the SAME
 *    transaction. It returns whether the applicant row was deleted, and throws a typed error to refuse.
 */
export interface AccountEraser {
  /** Advisory, lock-free: `true` while a D3a block (settlement in flight, manual refund pending, open dispute) still holds. */
  isBlocked(applicantId: string): Promise<boolean>;
  /**
   * `requirePending` (the system's U-T4-1 retry): D1 re-marks the request ONLY while the paused request still stands; a
   * request the user withdrew meanwhile answers a typed 409 `STATE_CONFLICT` and nothing is marked or erased.
   */
  prepare(applicantId: string, options?: { readonly requirePending: boolean }): Promise<void>;
  finalize(applicantId: string, erase: (tx: TxScope) => Promise<boolean>): Promise<boolean>;
}

/** Access-token issuer (ES256 JWT, aud=app, 15 min). */
export interface AccessTokenPort {
  issue(
    applicantId: string,
    sessionId: string,
  ): Promise<{ readonly token: string; readonly expiresIn: number }>;
  /** `undefined` for any invalid / expired / foreign token. */
  verify(token: string): Promise<{ readonly applicantId: string; readonly sessionId: string } | undefined>;
}
