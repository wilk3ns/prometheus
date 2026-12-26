import { pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';

export type AdminProfileCorrection =
  | { readonly kind: 'CORRECTED'; readonly profileVersion: number; readonly becameMinor: boolean }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly constraint: string };

/**
 * `POST /admin/applicants/:applicantId/profile-correction` on the identity side: the definer `identity.api_correct_applicant_profile` (0020, 0041: the step-up proof in the
 * database, bound to every field that was signed, then the privileged correction of a completed profile). A CHECK of the profile (a citizenship or residence inside the EU, a minor without the notice) is a business
 * answer, `REFUSED` with the constraint's closed name; anything else is thrown. The applicant row is read first so an unknown id is a 404 and not a silent no-op update.
 */
export class KyselyProfileCorrection {
  async correct(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly applicantId: string;
      readonly dob: string;
      readonly citizenshipCountry: string;
      readonly residenceCountry: string;
      readonly minorNoticeAckAt: string | null;
      readonly minorNoticeCopySha256: string | null;
      readonly reason: string;
    },
  ): Promise<AdminProfileCorrection> {
    const trx = toKysely(tx);
    const exists = await trx
      .selectFrom('identity.applicant')
      .select('id')
      .where('id', '=', input.applicantId)
      .executeTakeFirst();
    if (exists === undefined) return { kind: 'NOT_FOUND' };
    try {
      await sql`SELECT identity.api_correct_applicant_profile(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.applicantId}::uuid,
          ${input.dob}::date, ${input.citizenshipCountry}::bpchar, ${input.residenceCountry}::bpchar, ${input.minorNoticeAckAt},
          ${input.minorNoticeCopySha256}::bpchar, ${input.reason})`.execute(trx);
    } catch (error) {
      if (pgErrorCode(error) === '23514') {
        const named = /constraint "([a-z0-9_]+)"/.exec(error instanceof Error ? error.message : '')?.[1];
        return { kind: 'REFUSED', constraint: (named ?? 'profile_check').toUpperCase() };
      }
      throw error;
    }
    // the definer stamps the pending notice with now(): the value of THIS transaction means this correction asked for it
    const v = await trx
      .selectFrom('identity.applicant')
      .select([
        'profile_version',
        sql<boolean>`minor_reack_required_at IS NOT DISTINCT FROM now()`.as('became_minor'),
      ])
      .where('id', '=', input.applicantId)
      .executeTakeFirstOrThrow();
    return { kind: 'CORRECTED', profileVersion: v.profile_version, becameMinor: v.became_minor };
  }
}
