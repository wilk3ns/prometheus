import type { AdminRole, WebAuthnAssertion } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import type { CleanAudit } from '../domain/audit.js';
import type { CapabilityRow } from '../domain/capabilities.js';
import type { ConsumeRefusal, DbDisagreementCode } from '../domain/security-event.js';

/** Who is calling, as resolved from the live session row on every request (a revoked session, a suspended admin or a changed role bites at once). */
export interface AdminPrincipal {
  readonly adminId: string;
  readonly role: AdminRole;
  readonly sessionId: string;
  /** The capabilities the admin's role holds RIGHT NOW (`ops.role_permission`, loaded with the session row on every request: there is no cache to invalidate). */
  readonly capabilities: ReadonlySet<string>;
}

export interface CredentialRow {
  readonly adminId: string;
  readonly adminRole: AdminRole;
  readonly adminActive: boolean;
  /** base64url */
  readonly credentialId: string;
  readonly publicKeyCose: Uint8Array;
  readonly signCount: number;
  readonly transports: readonly string[];
  readonly revoked: boolean;
}

/** A challenge row as the plain read sees it (the row is immutable but for its single consumption, so an unlocked read is safe). */
export interface StoredChallenge {
  readonly challengeSha256: string;
  readonly adminId: string | null;
  readonly purpose: 'LOGIN' | 'STEP_UP';
  readonly actionType: string | null;
  readonly payloadSha256: string | null;
}

export interface NewChallenge {
  readonly challengeSha256: string;
  readonly adminId: string | null;
  readonly purpose: 'LOGIN' | 'STEP_UP';
  readonly actionType: string | null;
  readonly payloadSha256: string | null;
  readonly ttlSeconds: number;
}

/** The step-up an action was authorised by, handed to the action's `work` (the curator needs the challenge hash, the assertion and the advanced counter, TC-19 F-15 step 2). */
export interface StepUpProof {
  readonly challengeSha256: string;
  readonly credentialIdB64u: string;
  readonly assertedSignCount: number;
  readonly assertion: WebAuthnAssertion;
}

/** What the database said about one consumption (`ops.consume_webauthn_challenge`): the admin's role, or the refusal and whether it contradicts the verifier. */
export type ConsumeResult =
  | { readonly consumed: true; readonly role: AdminRole }
  | {
      readonly consumed: false;
      readonly refusal: ConsumeRefusal;
      /** Set when the database refused a structural fact the application had accepted (the signature was verified): a P1 security event, never a caller-visible reason. */
      readonly dbDisagreement?: DbDisagreementCode;
    };

export interface ConsumeInput {
  readonly challengeSha256: string;
  readonly purpose: 'LOGIN' | 'STEP_UP';
  readonly adminId: string;
  /** base64url, as stored in `ops.admin_credential` */
  readonly credentialIdB64u: string;
  readonly newSignCount: number;
  /** The assertion the verifier accepted: its base64url fields are stored as received (write-once evidence for the independent re-verification). */
  readonly assertion: WebAuthnAssertion;
}

/** One step-up assertion as the core is asked to verify it: the credential (base64url) and the assertion's own bytes. */
export type StepUpSubmission = Pick<ConsumeInput, 'challengeSha256' | 'credentialIdB64u' | 'assertion'>;

export interface AuditRow extends CleanAudit {
  readonly eventUuid: string;
  readonly adminId: string;
  readonly adminRole: AdminRole;
  readonly stepUpChallengeSha256: string | null;
  readonly ipHmac: string;
}

/** Everything one admin unit of work touches, inside ONE transaction on the `ops_api_server` login (a failure anywhere rolls the counter, the challenge, the action and the audit row back together). */
export interface AdminTx {
  /** The open transaction, for the module adapters that perform the action itself (the thread takeover, M-C2's mutations). */
  readonly scope: TxScope;
  /** A plain SELECT of an unconsumed, unexpired (database clock) challenge; `undefined` otherwise. It locks nothing: the consume definer serialises concurrent consumers. */
  readChallenge(sha256: string, purpose: 'LOGIN' | 'STEP_UP'): Promise<StoredChallenge | undefined>;
  findCredential(credentialIdB64u: string): Promise<CredentialRow | undefined>;
  /**
   * `ops.consume_webauthn_challenge` (migrator-owned): the ONLY way a challenge is consumed and a counter advanced. In one locked step it checks the
   * challenge is live and bound to this admin, the credential is unrevoked, the admin ACTIVE and (STEP_UP) the live capability held, that the
   * assertion's `clientDataJSON` carries this challenge and `webauthn.get`, that UP and UV are set and the counter matches; then it advances the
   * counter, consumes the challenge and stores the assertion write-once. It runs in a SAVEPOINT: a refusal leaves the transaction usable.
   */
  consumeChallenge(input: ConsumeInput): Promise<ConsumeResult>;
  insertSession(row: {
    readonly id: string;
    readonly adminId: string;
    readonly jtiSha256: string;
    readonly ttlSeconds: number;
  }): Promise<Date>;
  recordLogin(adminId: string): Promise<void>;
  revokeSession(sessionId: string): Promise<void>;
  insertAudit(row: AuditRow): Promise<void>;
}

/** What a READ sees: the open transaction and the audit writer (a read that must be audited writes its row in the same transaction). */
export type AdminReadTx = Pick<AdminTx, 'scope' | 'insertAudit'>;

export interface AdminStore {
  /** Runs `work` in ONE transaction of `runTx` (the only opener): everything it does commits or rolls back together. */
  atomically<T>(work: (tx: AdminTx) => Promise<T>, isolation?: 'DEFAULT' | 'SERIALIZABLE'): Promise<T>;
  insertChallenge(row: NewChallenge): Promise<void>;
  /** Hands the assertion to the core's verifier (`ops.step_up_submission`), committed on its own: the core cannot see an open transaction. A second submission of the same bytes is a no-op; `false` when the challenge is spent or expired. */
  submitStepUp(submission: StepUpSubmission): Promise<boolean>;
  /** What the core recorded about exactly these bytes, or `undefined` when it has not looked yet. */
  stepUpVerdict(submission: StepUpSubmission): Promise<'PASS' | 'FAIL' | undefined>;
  /**
   * Deletes the challenges nobody can need any more (the `ops_api_server` login holds DELETE on exactly this table): an UNCONSUMED one an hour
   * after it expired, a CONSUMED one only after 30 days (the curator re-verifies a consumed step-up inside its 24 h inbox window, and the audit
   * row joins to it for forensics). Run by the periodic ops-api job, never by an anonymous request.
   */
  purgeStaleChallenges(): Promise<number>;
  activeCredentialIds(adminId: string): Promise<string[]>;
  findLiveSession(jtiSha256: string): Promise<AdminPrincipal | undefined>;
  /** The boot read of `ops.role_permission` (capability, kind, default_roles, ceiling) that `assertCapabilityCatalogue` compares with the code's catalogue. */
  readCapabilityRows(): Promise<readonly CapabilityRow[]>;
}

export interface AdminSessionTokens {
  issue(adminId: string, jti: string, ttlSeconds: number): Promise<string>;
  /** `undefined` for any invalid, expired, foreign (wrong audience, wrong amr) token. */
  verify(token: string): Promise<{ readonly adminId: string; readonly jti: string } | undefined>;
}

/** The thread takeover flag lives in `msg.conversation_thread` (the msg module owns the table); this is its write port. */
export interface ThreadTakeoverPort {
  /**
   * Sets or clears the flag inside the admin's transaction; returns the previous state, or `undefined` when the applicant does not exist. The database proves that the step-up of
   * `challengeSha256` was consumed in this transaction for exactly these values, so `reason` is the text that was signed and not the scrubbed one.
   */
  set(
    tx: TxScope,
    input: {
      readonly applicantId: string;
      readonly active: boolean;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reasonCode: string;
      readonly reason: string;
    },
  ): Promise<{ readonly wasActive: boolean } | undefined>;
}

/** The refund-approval gate as the admin plane sees it (the commerce module implements it structurally; admin never imports commerce). */
export interface RefundApprovalPort {
  /** The approval queue, oldest first: ids, category, amounts and ages only (no PII). */
  listPending(tx: TxScope): Promise<readonly PendingRefund[]>;
  /**
   * Approves one request inside the admin's transaction: the step-up challenge is ALREADY consumed in it (the runner did), so the SQL function sees
   * `consumed_at = now()`. `REFUSED` / `NOT_FOUND` are answers, never exceptions; a refusal aborts nothing the caller must undo (the caller throws).
   */
  approve(
    tx: TxScope,
    input: { readonly requestId: string; readonly adminId: string; readonly challengeSha256: string },
  ): Promise<RefundApprovalOutcome>;
}

export interface PendingRefund {
  readonly id: string;
  readonly category: string;
  readonly groupKey: string;
  readonly amountCents: bigint | null;
  readonly ageSeconds: number;
  readonly legs: number;
}

export type RefundApprovalOutcome =
  | {
      readonly kind: 'APPROVED';
      /** Legs released by THIS call (empty when the request was already approved). */
      readonly newlyApproved: readonly string[];
      /** `true` when THIS call's step-up approved the request; a replay or a concurrent loser made no approval and its audit row says so. */
      readonly approvedHere: boolean;
      readonly legs: number;
      readonly amountCents: bigint | null;
      readonly category: string;
    }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly code: 'ROLE' | 'CAP_EXCEEDED' | 'IS_CREATOR' | 'STEP_UP_MISSING' };
