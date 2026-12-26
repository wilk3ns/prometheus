import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { pgErrorCode, toKysely } from '@prometheus/db';
import type { WebAuthnAssertion } from '@prometheus/contracts';
import { AdminSqlError, adminSql, corePassedStepUpSql } from '@prometheus/db/testing';
import type { WebAuthnRequestOptions } from '@prometheus/infra-ports';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';
import type { AdminTx, ConsumeResult } from '../../src/modules/admin/index.js';
import { asMigrator } from './migrator-sql.js';
import { ORIGIN, RP_ID, type OpsApiIt, type TestAdmin } from './ops-api-it.js';

/**
 * Step-up fixtures that go through the REAL consumption path (`ops.consume_webauthn_challenge`, reviewer M-1): a challenge row stored by the ops-api's own
 * INSERT, an assertion made by the admin's software authenticator over that challenge, and the store's `consumeChallenge`. Nothing here writes
 * `consumed_at` itself: since 0021 only the definer can (and a fixture that needs a pre-consumed row inserts it as the migrator: `asMigrator`).
 */
export interface StoredStepUp {
  readonly sha: string;
  readonly challenge: Buffer;
  readonly adminId: string;
  readonly action: string;
}

/** Stores a STEP_UP challenge for `action` of `who` (the payload hash is an arbitrary one unless `payload` is given). */
export async function storeStepUp(
  it$: OpsApiIt,
  who: TestAdmin,
  action: string,
  payload: Record<string, unknown> = { probe: randomUUID() },
  ttlSeconds = 60,
): Promise<StoredStepUp> {
  const challenge = randomBytes(32);
  const sha = sha256Hex(challenge);
  await it$.store.insertChallenge({
    challengeSha256: sha,
    adminId: who.id,
    purpose: 'STEP_UP',
    actionType: action,
    payloadSha256: payloadSha256(payload),
    ttlSeconds,
  });
  return { sha, challenge, adminId: who.id, action };
}

export const optionsFor = (challenge: Buffer): WebAuthnRequestOptions => ({
  challenge: challenge.toString('base64url'),
  rpId: RP_ID,
  timeout: 60_000,
  userVerification: 'required',
  allowCredentials: [],
});

/** One assertion of `who` over `challenge`, with the counter the authenticator reports in it. */
export function assertionOf(
  who: TestAdmin,
  challenge: Buffer,
): { assertion: WebAuthnAssertion; signCount: number } {
  const assertion = who.auth.assert(optionsFor(challenge), ORIGIN) as unknown as WebAuthnAssertion;
  return { assertion, signCount: who.auth.signCount };
}

const NOT_SUBMITTABLE = /STEP_UP_SUBMISSION_NOT_LIVE|violates check constraint/;
const bytes = (b64u: string): Buffer => Buffer.from(b64u, 'base64url');

/**
 * What the core does with an assertion before the ops-api may consume it (0041), recorded as passed whatever its signature says: these fixtures are about what comes AFTER that check, and the check
 * itself has its own IT (`t8-p13b-step-up.it.ts`). An assertion the submission table refuses (malformed, or a challenge that is spent or expired) stays unverified, and the definer refuses it.
 */
export function passByCore(challengeSha256: string, credentialIdB64u: string, a: WebAuthnAssertion): void {
  try {
    asMigrator(
      `SET LOCAL lock_timeout = '1s'; ${corePassedStepUpSql({
        challengeSha256,
        credentialId: bytes(credentialIdB64u),
        clientDataJson: bytes(a.response.clientDataJSON),
        authenticatorData: bytes(a.response.authenticatorData),
        signature: bytes(a.response.signature),
      })}`,
    );
  } catch (error) {
    if (!(error instanceof AdminSqlError) || !NOT_SUBMITTABLE.test(error.message)) throw error;
  }
}

/** The consumption of `stored` inside the caller's transaction, with a fresh assertion by `who` (or the given ones). */
export async function consumeIn(
  tx: AdminTx,
  who: TestAdmin,
  stored: StoredStepUp,
  over: Partial<{
    adminId: string;
    assertion: WebAuthnAssertion;
    signCount: number;
    purpose: 'LOGIN' | 'STEP_UP';
  }> = {},
): Promise<ConsumeResult> {
  const made = over.assertion === undefined ? assertionOf(who, stored.challenge) : undefined;
  const assertion = over.assertion ?? (made as { assertion: WebAuthnAssertion }).assertion;
  if ((over.purpose ?? 'STEP_UP') === 'STEP_UP') passByCore(stored.sha, who.auth.credentialIdB64u, assertion);
  return tx.consumeChallenge({
    challengeSha256: stored.sha,
    purpose: over.purpose ?? 'STEP_UP',
    adminId: over.adminId ?? who.id,
    credentialIdB64u: who.auth.credentialIdB64u,
    newSignCount: over.signCount ?? made?.signCount ?? 0,
    assertion,
  });
}

/**
 * Stores a challenge for `action` (bound to `payload` when given), consumes it through the definer and runs `work` in the same transaction (what the runner
 * does around an action).
 */
export async function inStepUpTx<T>(
  it$: OpsApiIt,
  who: TestAdmin,
  action: string,
  work: (tx: AdminTx, stored: StoredStepUp) => Promise<T>,
  payload?: Record<string, unknown>,
): Promise<T> {
  const stored = await storeStepUp(it$, who, action, payload);
  return it$.store.atomically(async (tx) => {
    const consumed = await consumeIn(tx, who, stored);
    if (!consumed.consumed) throw new Error(`the fixture's consumption was refused: ${consumed.refusal}`);
    return work(tx, stored);
  });
}

export { asMigrator };

export type RolePermissionAttempt =
  | { readonly ok: true; readonly before: string; readonly after: string; readonly version: number }
  | { readonly ok: false; readonly code: string | undefined; readonly message: string };

/**
 * A founder edit of one capability's role set through the REAL definer (`ops.api_set_role_permission`): a SUPER_ADMIN's step-up for ROLE_PERMISSION_SET
 * bound to the exact payload the SQL recomputes, consumed through `consume_webauthn_challenge`. The refusal of the definer is a VALUE (`ok: false`):
 * the whole transaction rolled back, so a refused edit changed nothing.
 */
export async function attemptRolePermission(
  it$: OpsApiIt,
  by: TestAdmin,
  capability: string,
  roles: readonly string[],
  over: { readonly version?: number; readonly reason?: string } = {},
): Promise<RolePermissionAttempt> {
  const canon = [...new Set(roles)].sort();
  const reason = over.reason ?? 'it founder grant';
  const version =
    over.version ??
    Number(adminSql(`SELECT version FROM ops.role_permission WHERE capability = '${capability}'`));
  const payload = { capability, expected_version: version, reason, roles: canon };
  const stored = await storeStepUp(it$, by, 'ROLE_PERMISSION_SET', payload);
  try {
    return await it$.store.atomically(async (tx) => {
      const consumed = await consumeIn(tx, by, stored);
      if (!consumed.consumed) throw new Error(`the fixture's consumption was refused: ${consumed.refusal}`);
      const out = await sql<{ out_before: string[]; out_after: string[]; out_version: string }>`
        SELECT * FROM ops.api_set_role_permission(${by.id}::uuid, ${stored.sha}::bpchar, ${capability}, ${canon}::text[], ${version}::bigint, ${reason})`.execute(
        toKysely(tx.scope),
      );
      const row = out.rows[0];
      if (row === undefined) throw new Error('the definer returned no row');
      return {
        ok: true as const,
        before: row.out_before.join(','),
        after: row.out_after.join(','),
        version: Number(row.out_version),
      };
    });
  } catch (error) {
    return { ok: false, code: pgErrorCode(error), message: error instanceof Error ? error.message : '' };
  }
}

/** The same, for a legal edit: a refusal is an error. */
export async function setRolePermission(
  it$: OpsApiIt,
  by: TestAdmin,
  capability: string,
  roles: readonly string[],
  reason = 'it founder grant',
): Promise<{ readonly before: string; readonly after: string; readonly version: number }> {
  const out = await attemptRolePermission(it$, by, capability, roles, { reason });
  if (!out.ok) throw new Error(`role permission edit refused: ${out.message}`);
  return out;
}

/** Back to the seed: every role set equals its default again (as the migrator: the definers keep their history, a fixture only needs the state). */
export function restoreRolePermissions(adminId: string): void {
  asMigrator(
    `UPDATE ops.role_permission SET roles = default_roles, version = version + 1, updated_by_admin_id = '${adminId}' WHERE roles <> default_roles`,
  );
}
