import type { AdminRole } from '@prometheus/contracts';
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

export interface AdminStore {
  /** Runs `work` in ONE transaction of `runTx` (the only opener): everything it does commits or rolls back together. */
  atomically<T>(work: (tx: AdminTx) => Promise<T>): Promise<T>;
  insertChallenge(row: NewChallenge): Promise<void>;
  /** Deletes challenges that expired more than an hour ago (the `ops_api_server` login holds DELETE on exactly this table). */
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
