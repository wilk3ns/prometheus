import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import type { BreakGlassPort, GrantTarget, LiveGrant } from '../app/resolution-ports.js';

/**
 * `ops.break_glass_grant` (0017, guarded in 0021): an INSERT is bound to the step-up consumed in this transaction by the row's own trigger, its lifetime is capped at 300 s by a
 * CHECK, and a revocation is the one permitted UPDATE. This adapter writes the row with the database clock and reads a grant as LIVE by the same clock, so a skewed application
 * host can neither extend nor shorten a grant.
 */
export class KyselyBreakGlassStore implements BreakGlassPort {
  async open(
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
  > {
    const trx = toKysely(tx);
    const { target } = input;
    const applicantId =
      target.kind === 'APPLICANT_PII'
        ? (
            await trx
              .selectFrom('identity.applicant')
              .select('id')
              .where('id', '=', target.applicantId)
              .executeTakeFirst()
          )?.id
        : (
            await trx
              .selectFrom('vault.document')
              .select('applicant_id')
              .where('id', '=', target.documentId)
              .executeTakeFirst()
          )?.applicant_id;
    if (applicantId === undefined) return { kind: 'TARGET_NOT_FOUND' };
    const row = await trx
      .insertInto('ops.break_glass_grant')
      .values({
        id: input.id,
        admin_user_id: input.adminId,
        target_kind: target.kind,
        applicant_id: applicantId,
        document_id: target.kind === 'DOCUMENT' ? target.documentId : null,
        reason: input.reason,
        step_up_challenge_sha256: input.challengeSha256,
        expires_at: sql<Date>`now() + interval '300 seconds'`,
      })
      .returning(['id', 'expires_at'])
      .executeTakeFirstOrThrow();
    return { kind: 'GRANTED', grant: { id: row.id, expiresAt: row.expires_at }, applicantId };
  }

  async live(tx: TxScope, adminId: string, target: GrantTarget): Promise<LiveGrant | undefined> {
    const base = toKysely(tx)
      .selectFrom('ops.break_glass_grant')
      .select(['id', 'expires_at'])
      .where('admin_user_id', '=', adminId)
      .where('target_kind', '=', target.kind)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`);
    const row = await (
      target.kind === 'APPLICANT_PII'
        ? base.where('applicant_id', '=', target.applicantId)
        : base.where('document_id', '=', target.documentId)
    )
      .orderBy('expires_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row === undefined ? undefined : { id: row.id, expiresAt: row.expires_at };
  }
}
