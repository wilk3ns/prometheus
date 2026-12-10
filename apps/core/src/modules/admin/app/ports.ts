import type { AdminRole, WebAuthnAssertion } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import type { CleanAudit } from '../domain/audit.js';

/** Who is calling, as resolved from the live session row on every request (a revoked session, a suspended admin or a changed role bites at once). */
export interface AdminPrincipal {
  readonly adminId: string;
  readonly role: AdminRole;
  readonly sessionId: string;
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

export interface LockedChallenge {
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
  /** `SELECT ... FOR UPDATE` of an unconsumed, unexpired (database clock) challenge; `undefined` otherwise. */
  lockChallenge(sha256: string, purpose: 'LOGIN' | 'STEP_UP'): Promise<LockedChallenge | undefined>;
  findCredential(credentialIdB64u: string): Promise<CredentialRow | undefined>;
  /** `ops.fn_advance_credential_counter` (migrator-owned, the ONLY writer of the counter); `false` = rejected (a rollback, a revoked key). */
  advanceCounter(credentialIdB64u: string, newCount: number): Promise<boolean>;
  consumeChallenge(sha256: string): Promise<void>;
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
  /**
   * Deletes the challenges nobody can need any more (the `ops_api_server` login holds DELETE on exactly this table): an UNCONSUMED one an hour
   * after it expired, a CONSUMED one only after 30 days (the curator re-verifies a consumed step-up inside its 24 h inbox window, and the audit
   * row joins to it for forensics). Run by the periodic ops-api job, never by an anonymous request.
   */
  purgeStaleChallenges(): Promise<number>;
  activeCredentialIds(adminId: string): Promise<string[]>;
  findLiveSession(jtiSha256: string): Promise<AdminPrincipal | undefined>;
}

export interface AdminSessionTokens {
  issue(adminId: string, jti: string, ttlSeconds: number): Promise<string>;
  /** `undefined` for any invalid, expired, foreign (wrong audience, wrong amr) token. */
  verify(token: string): Promise<{ readonly adminId: string; readonly jti: string } | undefined>;
}

/** The thread takeover flag lives in `msg.conversation_thread` (the msg module owns the table); this is its write port. */
export interface ThreadTakeoverPort {
  /** Sets or clears the flag inside the admin's transaction; returns the previous state, or `undefined` when the applicant does not exist. */
  set(
    tx: TxScope,
    input: {
      readonly applicantId: string;
      readonly active: boolean;
      readonly adminId: string;
      readonly reasonCode: string;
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
  | { readonly kind: 'REFUSED'; readonly code: 'ROLE' | 'CAP_EXCEEDED' | 'STEP_UP_MISSING' };
