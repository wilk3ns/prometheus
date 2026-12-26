import { toKysely, type TxScope } from '@prometheus/db';
import type { ConsentKind, Locale, OidcProvider } from '@prometheus/contracts';
import { pgErrorCode, runSerializable, runTx, type Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import { GRACE_SUPERSEDED, GRACE_WINDOW_MS, graceVerdict, type GraceFacts } from '../domain/refresh-grace.js';
import type {
  PendingDeletion,
  AccountState,
  ApplicantRow,
  AuthState,
  ClientFingerprint,
  GraceUse,
  CompletionWrite,
  ConsentRecordWrite,
  IdempotencyBegin,
  IdempotencyStore,
  IdentityStore,
  NewApplicant,
  NewSession,
  OtpChallenge,
  ProfilePatch,
  RotateOutcome,
  SessionSummary,
} from '../app/ports.js';

/**
 * IdentityStore over the app_core connection. S1: app_core has no DELETE on `identity.applicant`, no UPDATE /
 * DELETE on `identity.consent_record` and no access at all to `identity.privileged_op_guard`; account deletion
 * goes exclusively through the SECURITY DEFINER `identity.delete_account_cascade`.
 */
const UNIQUE_VIOLATION = '23505';

type ApplicantDb = Selectable<DB['identity.applicant']>;

function toApplicant(r: ApplicantDb): ApplicantRow {
  const attribution = r.attribution_json;
  return {
    id: r.id,
    fullNameLatin: r.full_name_latin,
    personalEmail: r.personal_email,
    emailVerifiedAt: r.email_verified_at,
    googleSub: r.google_sub,
    appleSub: r.apple_sub,
    identityAnchorHmac: r.identity_anchor_hmac,
    phoneE164: r.phone_e164,
    dob: r.dob,
    citizenshipCountry: r.citizenship_country,
    residenceCountry: r.residence_country,
    profileCompletedAt: r.profile_completed_at,
    minorNoticeAckAt: r.minor_notice_ack_at,
    preferredChannel: r.preferred_channel as ApplicantRow['preferredChannel'],
    preferredLanguage: r.preferred_language as Locale,
    status: r.status,
    profileVersion: r.profile_version,
    attribution:
      typeof attribution === 'object' && attribution !== null && !Array.isArray(attribution)
        ? attribution
        : {},
  };
}

function toChallenge(r: Selectable<DB['identity.email_otp_challenge']>): OtpChallenge {
  return {
    id: r.id,
    emailCanonicalHmac: r.email_canonical_hmac,
    emailRaw: r.email_raw,
    preferredLanguage: r.preferred_language as Locale,
    codeHash: r.code_hash,
    attempts: r.attempts,
    expiresAt: r.expires_at,
  };
}

const subColumn = (p: OidcProvider) => (p === 'GOOGLE' ? 'google_sub' : 'apple_sub');

export class KyselyIdentityStore implements IdentityStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    /** ADR-S-T7-24 grace window in ms; 0 disables the grace (the failing control of its tests). */
    private readonly refreshGraceMs: number = GRACE_WINDOW_MS,
  ) {}

  async insertNonce(nonceSha256: string, provider: OidcProvider, expiresAt: Date): Promise<void> {
    await this.db
      .insertInto('identity.oidc_nonce')
      .values({ nonce_sha256: nonceSha256, provider, expires_at: expiresAt })
      .execute();
  }

  async consumeNonce(nonceSha256: string, provider: OidcProvider): Promise<boolean> {
    const row = await this.db
      .updateTable('identity.oidc_nonce')
      .set({ consumed_at: sql`now()` })
      .where('nonce_sha256', '=', nonceSha256)
      .where('provider', '=', provider)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`)
      .returning('nonce_sha256')
      .executeTakeFirst();
    return row !== undefined;
  }

  async findApplicant(id: string): Promise<ApplicantRow | undefined> {
    const r = await this.db
      .selectFrom('identity.applicant')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return r === undefined ? undefined : toApplicant(r);
  }

  async findApplicantBySub(provider: OidcProvider, subject: string): Promise<ApplicantRow | undefined> {
    const r = await this.db
      .selectFrom('identity.applicant')
      .selectAll()
      .where(subColumn(provider), '=', subject)
      .executeTakeFirst();
    return r === undefined ? undefined : toApplicant(r);
  }

  async findApplicantByEmailHmac(emailCanonicalHmac: string): Promise<ApplicantRow | undefined> {
    const r = await this.db
      .selectFrom('identity.applicant')
      .selectAll()
      .where('email_canonical_hmac', '=', emailCanonicalHmac)
      .executeTakeFirst();
    return r === undefined ? undefined : toApplicant(r);
  }

  async insertApplicant(a: NewApplicant): Promise<boolean> {
    try {
      await this.db
        .insertInto('identity.applicant')
        .values({
          id: a.id,
          personal_email: a.personalEmail,
          email_canonical_hmac: a.emailCanonicalHmac,
          identity_anchor_hmac: a.identityAnchorHmac,
          email_verified_at: a.emailVerifiedAt,
          google_sub: a.googleSub,
          apple_sub: a.appleSub,
          preferred_language: a.preferredLanguage,
          full_name_latin: a.fullNameLatin,
        })
        .execute();
      return true;
    } catch (error) {
      if (pgErrorCode(error) === UNIQUE_VIOLATION) return false;
      throw error;
    }
  }

  async linkSubject(applicantId: string, provider: OidcProvider, subject: string): Promise<boolean> {
    const column = subColumn(provider);
    try {
      const r = await this.db
        .updateTable('identity.applicant')
        .set({ [column]: subject })
        .where('id', '=', applicantId)
        .where(column, 'is', null)
        .returning('id')
        .executeTakeFirst();
      return r !== undefined;
    } catch (error) {
      if (pgErrorCode(error) === UNIQUE_VIOLATION) return false;
      throw error;
    }
  }

  async markEmailVerified(applicantId: string): Promise<void> {
    await this.db
      .updateTable('identity.applicant')
      .set({ email_verified_at: sql`now()` })
      .where('id', '=', applicantId)
      .where('email_verified_at', 'is', null)
      .execute();
  }

  async touchLogin(applicantId: string): Promise<void> {
    await this.db
      .updateTable('identity.applicant')
      .set({ last_login_at: sql`now()` })
      .where('id', '=', applicantId)
      .execute();
  }

  async replaceChallenge(c: OtpChallenge & { magicTokenSha256: string; ipHash: string }): Promise<void> {
    await runTx(this.db, 'DEFAULT', async (trx) => {
      await trx
        .updateTable('identity.email_otp_challenge')
        .set({ consumed_at: sql`now()` })
        .where('email_canonical_hmac', '=', c.emailCanonicalHmac)
        .where('consumed_at', 'is', null)
        .execute();
      await trx
        .insertInto('identity.email_otp_challenge')
        .values({
          id: c.id,
          email_canonical_hmac: c.emailCanonicalHmac,
          email_raw: c.emailRaw,
          preferred_language: c.preferredLanguage,
          code_hash: c.codeHash,
          magic_token_sha256: c.magicTokenSha256,
          ip_hash: c.ipHash,
          expires_at: c.expiresAt,
        })
        .execute();
    });
  }

  async findActiveChallenge(emailCanonicalHmac: string): Promise<OtpChallenge | undefined> {
    const r = await this.db
      .selectFrom('identity.email_otp_challenge')
      .selectAll()
      .where('email_canonical_hmac', '=', emailCanonicalHmac)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();
    return r === undefined ? undefined : toChallenge(r);
  }

  async registerAttempt(challengeId: string, maxAttempts: number): Promise<number | undefined> {
    // one atomic UPDATE: concurrent guesses can never exceed the cap (CHECK attempts BETWEEN 0 AND 5 backstops)
    const r = await this.db
      .updateTable('identity.email_otp_challenge')
      .set({ attempts: sql`attempts + 1` })
      .where('id', '=', challengeId)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`)
      .where('attempts', '<', maxAttempts)
      .returning('attempts')
      .executeTakeFirst();
    return r?.attempts;
  }

  async consumeChallenge(challengeId: string): Promise<boolean> {
    const r = await this.db
      .updateTable('identity.email_otp_challenge')
      .set({ consumed_at: sql`now()` })
      .where('id', '=', challengeId)
      .where('consumed_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    return r !== undefined;
  }

  async consumeMagicToken(magicTokenSha256: string): Promise<OtpChallenge | undefined> {
    const r = await this.db
      .updateTable('identity.email_otp_challenge')
      .set({ consumed_at: sql`now()` })
      .where('magic_token_sha256', '=', magicTokenSha256)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`)
      .returningAll()
      .executeTakeFirst();
    return r === undefined ? undefined : toChallenge(r);
  }

  async insertSession(s: NewSession): Promise<void> {
    await this.db
      .insertInto('identity.auth_session')
      .values({
        id: s.id,
        applicant_id: s.applicantId,
        family_id: s.familyId,
        refresh_token_sha256: s.refreshTokenSha256,
        ip_hash: s.ipHash,
        user_agent_summary: s.userAgentSummary,
        expires_at: s.expiresAt,
      })
      .execute();
  }

  async rotateSession(
    refreshTokenSha256: string,
    next: Omit<NewSession, 'applicantId' | 'familyId'>,
  ): Promise<RotateOutcome> {
    const outcome = await runTx(this.db, 'DEFAULT', async (trx): Promise<RotateOutcome> => {
      const probe = await trx
        .selectFrom('identity.auth_session')
        .select('family_id')
        .where('refresh_token_sha256', '=', refreshTokenSha256)
        .executeTakeFirst();
      if (probe === undefined) return { kind: 'INVALID' };
      const familyId = probe.family_id;
      // ADR-S-T7-24: the whole family is locked (ascending ids) before anything is read, so two requests of one family are
      // serialised and the second sees the first's replacement; the next statement takes a fresh snapshot of the family.
      await trx
        .selectFrom('identity.auth_session')
        .select('id')
        .where('family_id', '=', familyId)
        .orderBy('id')
        .forUpdate()
        .execute();
      const current = await trx
        .selectFrom('identity.auth_session')
        .selectAll()
        .select(
          sql<number | null>`(extract(epoch from (clock_timestamp() - replaced_at)) * 1000)::float8`.as(
            'elapsed_ms',
          ),
        )
        .where('refresh_token_sha256', '=', refreshTokenSha256)
        .executeTakeFirst();
      if (current === undefined) return { kind: 'INVALID' };
      if (current.revoked_at !== null) {
        const cause = current.revoke_reason === GRACE_SUPERSEDED ? 'SUPERSEDED_TOKEN' : 'REVOKED_TOKEN';
        return { kind: 'REUSE_DETECTED', familyId, cause };
      }
      let grace: GraceUse | undefined;
      if (current.replaced_by_session_id !== null) {
        const verdict = graceVerdict(await this.graceFacts(trx, current, next));
        if (!verdict.ok) return { kind: 'REUSE_DETECTED', familyId, cause: verdict.cause };
        grace = {
          predecessorId: current.id,
          supersededHeadId: current.replaced_by_session_id,
          deltaMs: Math.round(current.elapsed_ms ?? 0),
        };
      } else if (current.expires_at <= new Date()) {
        return { kind: 'INVALID' };
      }
      await trx
        .insertInto('identity.auth_session')
        .values({
          id: next.id,
          applicant_id: current.applicant_id,
          family_id: familyId,
          refresh_token_sha256: next.refreshTokenSha256,
          ip_hash: next.ipHash,
          user_agent_summary: next.userAgentSummary,
          expires_at: next.expiresAt,
        })
        .execute();
      if (grace === undefined) {
        await trx
          .updateTable('identity.auth_session')
          .set({ replaced_by_session_id: next.id, replaced_at: sql`now()` })
          .where('id', '=', current.id)
          .execute();
      } else {
        // the head the predecessor's first rotation produced is superseded: revoked for good (a presented copy of it is a reuse)
        await trx
          .updateTable('identity.auth_session')
          .set({
            replaced_by_session_id: next.id,
            replaced_at: sql`now()`,
            revoked_at: sql`now()`,
            revoke_reason: GRACE_SUPERSEDED,
          })
          .where('id', '=', grace.supersededHeadId)
          .execute();
        await trx
          .updateTable('identity.auth_session')
          .set({ grace_used_at: sql`now()` })
          .where('id', '=', current.id)
          .execute();
      }
      return grace === undefined
        ? { kind: 'ROTATED', applicantId: current.applicant_id, familyId }
        : { kind: 'ROTATED', applicantId: current.applicant_id, familyId, grace };
    });
    // reuse of a rotated / revoked token: revoke EVERY session of the family (outside the read transaction)
    if (outcome.kind === 'REUSE_DETECTED')
      await this.revokeWholeFamily(outcome.familyId, 'REFRESH_REUSE_DETECTED');
    return outcome;
  }

  /** The facts of ADR-S-T7-24 about an already-replaced token `current`, read inside the caller's (locked or read-only) transaction. */
  private async graceFacts(
    ex: Pick<Database, 'selectFrom'>,
    current: {
      id: string;
      family_id: string;
      replaced_by_session_id: string | null;
      grace_used_at: Date | null;
      expires_at: Date;
      elapsed_ms: number | null;
    },
    client: ClientFingerprint,
  ): Promise<GraceFacts> {
    const head =
      current.replaced_by_session_id === null
        ? undefined
        : await ex
            .selectFrom('identity.auth_session')
            .select(['replaced_by_session_id', 'revoked_at', 'ip_hash', 'user_agent_summary', 'expires_at'])
            .where('id', '=', current.replaced_by_session_id)
            .executeTakeFirst();
    const spent = await ex
      .selectFrom('identity.auth_session')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('family_id', '=', current.family_id)
      .where('grace_used_at', '>', sql<Date>`now() - interval '24 hours'`)
      .executeTakeFirstOrThrow();
    return {
      windowMs: this.refreshGraceMs,
      elapsedMs: current.elapsed_ms,
      headFound: head !== undefined,
      headLive:
        head !== undefined &&
        head.replaced_by_session_id === null &&
        head.revoked_at === null &&
        head.expires_at > new Date(),
      clientMatchesHead:
        head !== undefined &&
        head.ip_hash === client.ipHash &&
        head.user_agent_summary === client.userAgentSummary,
      graceAlreadyUsed: current.grace_used_at !== null,
      gracesInFamilyLast24h: Number(spent.n),
    };
  }

  private async revokeWholeFamily(familyId: string, reason: string): Promise<void> {
    await this.db
      .updateTable('identity.auth_session')
      .set({ revoked_at: sql`now()`, revoke_reason: reason })
      .where('family_id', '=', familyId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async hasLiveSession(refreshTokenSha256: string, client: ClientFingerprint): Promise<boolean> {
    const row = await this.db
      .selectFrom('identity.auth_session as s')
      .innerJoin('identity.applicant as a', 'a.id', 's.applicant_id')
      .selectAll('s')
      .select(
        sql<number | null>`(extract(epoch from (clock_timestamp() - s.replaced_at)) * 1000)::float8`.as(
          'elapsed_ms',
        ),
      )
      .where('s.refresh_token_sha256', '=', refreshTokenSha256)
      .where('s.revoked_at', 'is', null)
      .where('s.expires_at', '>', sql<Date>`now()`)
      .executeTakeFirst();
    if (row === undefined) return false;
    if (row.replaced_by_session_id === null) return true;
    // a replaced token is live for the probe only when a refresh would still be granted its grace
    return graceVerdict(await this.graceFacts(this.db, row, client)).ok;
  }

  async revokeFamilyByRefreshToken(refreshTokenSha256: string, reason: string): Promise<void> {
    const row = await this.db
      .selectFrom('identity.auth_session')
      .select('family_id')
      .where('refresh_token_sha256', '=', refreshTokenSha256)
      .executeTakeFirst();
    if (row !== undefined) await this.revokeWholeFamily(row.family_id, reason);
  }

  async revokeFamily(applicantId: string, sessionId: string, reason: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('identity.auth_session')
      .select('family_id')
      .where('id', '=', sessionId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (row === undefined) return false;
    await this.revokeWholeFamily(row.family_id, reason);
    return true;
  }

  async listActiveSessions(applicantId: string): Promise<SessionSummary[]> {
    const rows = await this.db
      .selectFrom('identity.auth_session')
      .select(['id', 'family_id', 'created_at', 'expires_at', 'user_agent_summary'])
      .where('applicant_id', '=', applicantId)
      .where('revoked_at', 'is', null)
      .where('replaced_by_session_id', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`)
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      familyId: r.family_id,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      userAgentSummary: r.user_agent_summary,
    }));
  }

  async findAuthState(applicantId: string, sessionId: string): Promise<AuthState | undefined> {
    const r = await this.db
      .selectFrom('identity.auth_session as s')
      .innerJoin('identity.applicant as a', 'a.id', 's.applicant_id')
      .select(['s.id as session_id', 's.family_id', 'a.id as applicant_id', 'a.profile_completed_at'])
      .where('s.id', '=', sessionId)
      .where('s.applicant_id', '=', applicantId)
      .where('s.revoked_at', 'is', null)
      .executeTakeFirst();
    return r === undefined
      ? undefined
      : {
          applicantId: r.applicant_id,
          sessionId: r.session_id,
          familyId: r.family_id,
          profileCompletedAt: r.profile_completed_at,
        };
  }

  async completeProfile(w: CompletionWrite): Promise<boolean> {
    return runSerializable(
      this.db,
      async (trx) => {
        const updated = await trx
          .updateTable('identity.applicant')
          .set({
            full_name_latin: w.fullNameLatin,
            dob: w.dob,
            citizenship_country: w.citizenshipCountry,
            residence_country: w.residenceCountry,
            preferred_language: w.preferredLanguage,
            minor_notice_ack_at: w.minorNoticeCopySha256 === null ? null : sql`now()`,
            minor_notice_copy_sha256: w.minorNoticeCopySha256,
            profile_completed_at: sql`now()`,
            status: 'INTAKE_IN_PROGRESS',
          })
          .where('id', '=', w.applicantId)
          .where('profile_completed_at', 'is', null)
          .returning(['id', 'identity_anchor_hmac', 'email_canonical_hmac'])
          .executeTakeFirst();
        if (updated === undefined) return false;
        await trx
          .insertInto('identity.consent_record')
          .values(
            w.consents.map((c) => ({
              id: this.ids.next(),
              applicant_id: w.applicantId,
              consent_kind: c.kind,
              granted: c.granted,
              copy_key: c.copyKey,
              copy_sha256: c.copySha256,
              locale: c.locale,
            })),
          )
          .execute();
        // ENG-T3 §3.3 step 3: completion initialises the applicant's voice quota under the identity anchor.
        // ENG-T4 §0.3 Item 1: hydrated from the non-expired 180-day tombstones of the SAME anchor OR the same
        // canonical email (MAX / BOOL_OR), so deleting and re-registering (OIDC -> email OTP included) never resets
        // the free call. Seconds are clamped to the unpaid CHECK ceiling (a deleted paid bonus does not carry over).
        await sql`
          INSERT INTO intake.voice_quota
                 (applicant_id, identity_anchor_hmac, calls_used, seconds_used, retry_used, abuse_banned_at)
          SELECT ${w.applicantId}::uuid, ${updated.identity_anchor_hmac}::char(64),
                 coalesce(max(t.calls_used), 0), LEAST(coalesce(max(t.seconds_used), 0), 495),
                 coalesce(bool_or(t.retry_used), false), min(t.abuse_banned_at)
            FROM intake.quota_tombstone t
           WHERE t.expires_at > now()
             AND ((t.signal_kind = 'ANCHOR' AND t.signal_hmac = ${updated.identity_anchor_hmac}::char(64))
               OR (t.signal_kind = 'EMAIL' AND t.signal_hmac = ${updated.email_canonical_hmac}::char(64)))
          ON CONFLICT (applicant_id) DO NOTHING`.execute(trx);
        return true;
      },
      { maxAttempts: 4, label: 'identity.completeProfile' },
    );
  }

  async setAnalyticsOptOut(applicantId: string, optOut: boolean): Promise<boolean> {
    const r = await this.db
      .updateTable('identity.applicant')
      .set({ analytics_opt_out: optOut })
      .where('id', '=', applicantId)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  async updateProfile(applicantId: string, patch: ProfilePatch): Promise<ApplicantRow | undefined> {
    const r = await this.db
      .updateTable('identity.applicant')
      .set({
        ...(patch.fullNameLatin === undefined ? {} : { full_name_latin: patch.fullNameLatin }),
        ...(patch.phoneE164 === undefined ? {} : { phone_e164: patch.phoneE164 }),
        ...(patch.preferredLanguage === undefined ? {} : { preferred_language: patch.preferredLanguage }),
        ...(patch.preferredChannel === undefined ? {} : { preferred_channel: patch.preferredChannel }),
        profile_version: sql`profile_version + 1`,
      })
      .where('id', '=', applicantId)
      .returningAll()
      .executeTakeFirst();
    return r === undefined ? undefined : toApplicant(r);
  }

  appendConsents(applicantId: string, records: readonly ConsentRecordWrite[]): Promise<boolean> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx) => {
        if (records.some((r) => r.granted)) {
          // the share lock waits for a correction in flight, and a correction waits for this grant and then withdraws it
          const a = await trx
            .selectFrom('identity.applicant')
            .select('minor_reack_required_at')
            .where('id', '=', applicantId)
            .forShare()
            .executeTakeFirst();
          if (a !== undefined && a.minor_reack_required_at !== null) return false;
        }
        await this.appendConsentsIn(trx, applicantId, records);
        return true;
      },
      { label: 'consents' },
    );
  }

  acknowledgeMinorNotice(applicantId: string, record: ConsentRecordWrite): Promise<boolean> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx) => {
        const { rows } = await sql<{ done: boolean }>`
          SELECT identity.ack_minor_notice(${applicantId}::uuid, ${record.copySha256}::bpchar) AS done`.execute(
          trx,
        );
        if (rows[0]?.done !== true) return false;
        await this.appendConsentsIn(trx, applicantId, [record]);
        return true;
      },
      { label: 'minor-notice-ack' },
    );
  }

  private async appendConsentsIn(
    q: Database | Transaction<DB>,
    applicantId: string,
    records: readonly ConsentRecordWrite[],
  ): Promise<void> {
    if (records.length === 0) return;
    await q
      .insertInto('identity.consent_record')
      .values(
        records.map((c) => ({
          id: this.ids.next(),
          applicant_id: applicantId,
          consent_kind: c.kind,
          granted: c.granted,
          copy_key: c.copyKey,
          copy_sha256: c.copySha256,
          locale: c.locale,
        })),
      )
      .execute();
  }

  async latestConsent(applicantId: string, kind: ConsentKind): Promise<{ granted: boolean } | undefined> {
    return this.db
      .selectFrom('identity.consent_record')
      .select('granted')
      .where('applicant_id', '=', applicantId)
      .where('consent_kind', '=', kind)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  async setTelegramLink(applicantId: string, tokenSha256: string, expiresAt: Date): Promise<void> {
    await this.db
      .updateTable('identity.applicant')
      .set({ telegram_link_token_sha256: tokenSha256, telegram_link_expires_at: expiresAt })
      .where('id', '=', applicantId)
      .execute();
  }

  async telegramLinkedAt(applicantId: string): Promise<Date | null | undefined> {
    const r = await this.db
      .selectFrom('identity.applicant')
      .select('telegram_linked_at')
      .where('id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined ? undefined : r.telegram_linked_at;
  }

  async clearTelegramLink(applicantId: string): Promise<boolean> {
    // one statement: the previous value is read from the row the UPDATE locks, so two unlinks never both report a chat
    const r = await sql<{ was_linked: boolean }>`
      WITH prior AS (SELECT telegram_chat_id IS NOT NULL AS was_linked FROM identity.applicant WHERE id = ${applicantId}::uuid FOR UPDATE)
      UPDATE identity.applicant a
         SET telegram_chat_id = NULL, telegram_linked_at = NULL, telegram_link_token_sha256 = NULL, telegram_link_expires_at = NULL
        FROM prior
       WHERE a.id = ${applicantId}::uuid
      RETURNING prior.was_linked`.execute(this.db);
    return r.rows[0]?.was_linked === true;
  }

  async eraseIn(tx: TxScope, applicantId: string): Promise<boolean> {
    const trx = toKysely(tx);
    await sql`
      DELETE FROM identity.email_otp_challenge
       WHERE email_canonical_hmac = (SELECT email_canonical_hmac FROM identity.applicant WHERE id = ${applicantId}::uuid)`.execute(
      trx,
    );
    const { rows } = await sql<{ deleted: boolean }>`
      SELECT identity.delete_account_cascade(${applicantId}::uuid) AS deleted`.execute(trx);
    return rows[0]?.deleted === true;
  }

  async listPendingDeletion(limit: number, after?: PendingDeletion): Promise<PendingDeletion[]> {
    const rows = await this.db
      .selectFrom('identity.applicant')
      .select(['id', 'first_deletion_requested_at'])
      .where('first_deletion_requested_at', 'is not', null)
      // the cursor is a JS Date (millisecond precision) and `first_deletion_requested_at = now()` carries microseconds: ordering and
      // comparing on the raw column would re-return the cursor row on the next page, so BOTH use the millisecond-truncated value
      .$if(after !== undefined, (qb) =>
        qb.where(
          sql<boolean>`(date_trunc('milliseconds', first_deletion_requested_at), id) > (${after?.firstRequestedAt ?? null}::timestamptz, ${after?.applicantId ?? null}::uuid)`,
        ),
      )
      .orderBy(sql`date_trunc('milliseconds', first_deletion_requested_at)`)
      .orderBy('id')
      .limit(limit)
      .execute();
    return rows.flatMap((r) =>
      r.first_deletion_requested_at === null
        ? []
        : [{ applicantId: r.id, firstRequestedAt: r.first_deletion_requested_at }],
    );
  }

  async accountState(applicantId: string): Promise<AccountState | undefined> {
    const r = await this.db
      .selectFrom('identity.applicant')
      .select([
        'analytics_opt_out',
        'deletion_requested_at',
        'first_deletion_requested_at',
        'minor_reack_required_at',
      ])
      .where('id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined
      ? undefined
      : {
          analyticsOptOut: r.analytics_opt_out,
          deletionRequestedAt: r.first_deletion_requested_at ?? r.deletion_requested_at,
          minorReackRequired: r.minor_reack_required_at !== null,
        };
  }

  async cancelDeletion(applicantId: string): Promise<boolean> {
    const r = await this.db
      .updateTable('identity.applicant')
      .set({ deletion_requested_at: null, first_deletion_requested_at: null })
      .where('id', '=', applicantId)
      .where((eb) =>
        eb.or([
          eb('deletion_requested_at', 'is not', null),
          eb('first_deletion_requested_at', 'is not', null),
        ]),
      )
      .executeTakeFirst();
    return r.numUpdatedRows > 0n;
  }

  async unlinkSubjectsAndRevokeSessions(applicantId: string): Promise<void> {
    await runTx(this.db, 'DEFAULT', async (trx) => {
      await trx
        .updateTable('identity.applicant')
        .set({ google_sub: null, apple_sub: null })
        .where('id', '=', applicantId)
        .execute();
      await trx
        .updateTable('identity.auth_session')
        .set({ revoked_at: sql`now()`, revoke_reason: 'OIDC_LINK_REVOKED_EMAIL_PROOF' })
        .where('applicant_id', '=', applicantId)
        .where('revoked_at', 'is', null)
        .execute();
    });
  }

  async purgeExpiredCredentials(): Promise<{ challenges: number; nonces: number; idempotency: number }> {
    const challenges = await this.db
      .deleteFrom('identity.email_otp_challenge')
      .where((eb) =>
        eb.or([
          eb('consumed_at', '<', sql<Date>`now() - interval '1 hour'`),
          eb('expires_at', '<', sql<Date>`now() - interval '1 hour'`),
        ]),
      )
      .executeTakeFirst();
    const nonces = await this.db
      .deleteFrom('identity.oidc_nonce')
      .where((eb) =>
        eb.or([
          eb('consumed_at', '<', sql<Date>`now() - interval '1 hour'`),
          eb('expires_at', '<', sql<Date>`now() - interval '1 hour'`),
        ]),
      )
      .executeTakeFirst();
    const idempotency = await this.db
      .deleteFrom('identity.idempotency_record')
      .where('expires_at', '<=', sql<Date>`now()`)
      .executeTakeFirst();
    return {
      challenges: Number(challenges.numDeletedRows),
      nonces: Number(nonces.numDeletedRows),
      idempotency: Number(idempotency.numDeletedRows),
    };
  }
}

/** Idempotency records (24 h) in `identity.idempotency_record`; a placeholder row (status 102) marks in-flight. */
export const IDEMPOTENCY_TTL_HOURS = 24;
const IN_FLIGHT = 102;

export class KyselyIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Database) {}

  async begin(
    applicantId: string,
    route: string,
    key: string,
    requestSha256: string,
  ): Promise<IdempotencyBegin> {
    // an expired record no longer protects anything, and an in-flight placeholder older than 60 s belongs to a
    // crashed request (LOW-3): drop both first
    await this.db
      .deleteFrom('identity.idempotency_record')
      .where('applicant_id', '=', applicantId)
      .where('route', '=', route)
      .where('idempotency_key', '=', key)
      .where((eb) =>
        eb.or([
          eb('expires_at', '<=', sql<Date>`now()`),
          eb.and([
            eb('response_status', '=', IN_FLIGHT),
            eb('created_at', '<', sql<Date>`now() - interval '60 seconds'`),
          ]),
        ]),
      )
      .execute();
    const inserted = await this.db
      .insertInto('identity.idempotency_record')
      .values({
        applicant_id: applicantId,
        route,
        idempotency_key: key,
        request_sha256: requestSha256,
        response_status: IN_FLIGHT,
        response_body_json: JSON.stringify({}),
        expires_at: sql`now() + make_interval(hours => ${IDEMPOTENCY_TTL_HOURS})`,
      })
      .onConflict((oc) => oc.columns(['applicant_id', 'route', 'idempotency_key']).doNothing())
      .returning('idempotency_key')
      .executeTakeFirst();
    if (inserted !== undefined) return { kind: 'NEW' };
    const existing = await this.db
      .selectFrom('identity.idempotency_record')
      .select(['request_sha256', 'response_status', 'response_body_json'])
      .where('applicant_id', '=', applicantId)
      .where('route', '=', route)
      .where('idempotency_key', '=', key)
      .executeTakeFirst();
    if (existing === undefined) return { kind: 'IN_PROGRESS' };
    if (existing.request_sha256 !== requestSha256) return { kind: 'MISMATCH' };
    if (existing.response_status === IN_FLIGHT) return { kind: 'IN_PROGRESS' };
    return { kind: 'REPLAY', status: existing.response_status, body: existing.response_body_json };
  }

  async finish(
    applicantId: string,
    route: string,
    key: string,
    status: number,
    body: unknown,
  ): Promise<void> {
    await this.db
      .updateTable('identity.idempotency_record')
      .set({ response_status: status, response_body_json: JSON.stringify(body ?? null) })
      .where('applicant_id', '=', applicantId)
      .where('route', '=', route)
      .where('idempotency_key', '=', key)
      .execute();
  }

  async abandon(applicantId: string, route: string, key: string): Promise<void> {
    await this.db
      .deleteFrom('identity.idempotency_record')
      .where('applicant_id', '=', applicantId)
      .where('route', '=', route)
      .where('idempotency_key', '=', key)
      .execute();
  }
}
