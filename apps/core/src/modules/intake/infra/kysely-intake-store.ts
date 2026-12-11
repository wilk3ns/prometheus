import {
  ApiError,
  type Locale,
  type ProgramMatch,
  type SlotKey,
  type VoiceAgentProfile,
} from '@prometheus/contracts';
import { pgErrorCode, TxRetriesExhaustedError, runSerializable, runTx, type Database } from '@prometheus/db';
import { EconLedger } from '@prometheus/ai';
import { sha256Hex, type IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import { scheduleTimerIn } from '../../apps/index.js';
import { insertEligibilityMatches } from '../../matching/index.js';
import { voiceTimeoutKey } from '../domain/voice-timeout.js';
import type { AcademicProfileValues } from '../domain/slots.js';
import {
  decideVoiceCall,
  reconcileCall,
  refundCall,
  reserveCall,
  voiceCallKey,
  unattributedCallKey,
  chargeExtraCall,
  voicePlatformUsd,
  VOICE_CALL_CAP_USD,
  type CallKind,
  type QuotaState,
} from '../domain/voice-rules.js';
import type {
  ApplicantGate,
  BindOutcome,
  ChatInheritance,
  ChatSessionOutcome,
  CompletionResult,
  EndedReason,
  ExpiredSlot,
  ReconcileMode,
  VendorPurgeTarget,
  IntakeStore,
  NewSessionRecord,
  PostCallApplied,
  SessionRow,
  SlotAcquisition,
  StoredSlot,
  UnattributedOpened,
  VoiceLedgerRow,
} from '../app/ports.js';

/**
 * IntakeStore over the app_core connection. The spec'd intake transactions touch three schemas on purpose
 * (ENG-T3 §4.2 step 1 re-reads the identity gate; §4.3 completion sets `identity.applicant.status` and writes the
 * matching module's rows through its exported writer); every other identity / matching access goes through
 * those modules' public APIs. Every `econ.*` write goes through the transaction-scoped `EconLedger` (carry-in A4),
 * inside the same transaction as the intake write it accounts for.
 */
const UNIQUE_VIOLATION = '23505';
const VOICE_PROMPT_HASH = sha256Hex('voice:elevenlabs:agents-standard');
const VOICE_ROUTE = 'VOICE.post_call';

/** SQL twin of identity `isMinor` (`chk_completed_minor_ack` semantics). */
const MINOR_SQL = sql<boolean>`(a.dob > ((now() AT TIME ZONE 'UTC')::date - INTERVAL '18 years'))`;

type Trx = Transaction<DB>;

function toQuota(q: {
  calls_used: number;
  seconds_used: number;
  retry_used: boolean;
  paid_bonus_available: boolean;
  paid_bonus_used: boolean;
  abuse_banned_at: Date | null;
}): QuotaState {
  return {
    callsUsed: q.calls_used,
    secondsUsed: q.seconds_used,
    retryUsed: q.retry_used,
    paidBonusAvailable: q.paid_bonus_available,
    paidBonusUsed: q.paid_bonus_used,
    abuseBanned: q.abuse_banned_at !== null,
  };
}

/** Start of the current UTC day (the chat caps' calendar day). */
const UTC_DAY_START = sql<Date>`date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
const UTC_TODAY = sql<string>`(now() AT TIME ZONE 'UTC')::date`;

function toSession(r: {
  id: string;
  applicant_id: string;
  modality: string;
  language: string;
  status: string;
  voice_agent_profile: string;
  store_audio: boolean;
  provider_conversation_id: string | null;
  duration_seconds: number | null;
  slot_active: boolean | null;
}): SessionRow {
  return {
    id: r.id,
    applicantId: r.applicant_id,
    modality: r.modality as SessionRow['modality'],
    language: r.language as Locale,
    status: r.status as SessionRow['status'],
    profile: r.voice_agent_profile as VoiceAgentProfile,
    storeAudio: r.store_audio,
    providerConversationId: r.provider_conversation_id,
    durationSeconds: r.duration_seconds,
    slotActive: r.slot_active === true,
  };
}

export class KyselyIntakeStore implements IntakeStore {
  private readonly econ: EconLedger;

  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
  ) {
    this.econ = new EconLedger(ids);
  }

  async readGate(applicantId: string): Promise<ApplicantGate | undefined> {
    const r = await this.db
      .selectFrom('identity.applicant as a')
      .select([
        'a.id',
        'a.profile_completed_at',
        'a.minor_notice_ack_at',
        'a.dob',
        'a.citizenship_country',
        'a.residence_country',
        'a.identity_anchor_hmac',
        'a.email_canonical_hmac',
        'a.full_name_latin',
        'a.preferred_language',
        sql<string | null>`a.attribution_json->>'utm_class'`.as('utm_class'),
        MINOR_SQL.as('is_minor'),
      ])
      .where('a.id', '=', applicantId)
      .executeTakeFirst();
    if (r === undefined) return undefined;
    return {
      applicantId: r.id,
      profileCompleted: r.profile_completed_at !== null,
      minorAckRequiredButMissing: r.is_minor === true && r.minor_notice_ack_at === null,
      dob: r.dob,
      citizenshipCountry: r.citizenship_country,
      residenceCountry: r.residence_country,
      identityAnchorHmac: r.identity_anchor_hmac,
      emailCanonicalHmac: r.email_canonical_hmac,
      fullNameLatin: r.full_name_latin,
      preferredLanguage: r.preferred_language as Locale,
      utmClass: r.utm_class ?? undefined,
    };
  }

  private async lockQuota(trx: Trx, applicantId: string): Promise<QuotaState | undefined> {
    const q = await trx
      .selectFrom('intake.voice_quota')
      .selectAll()
      .where('applicant_id', '=', applicantId)
      .forUpdate()
      .executeTakeFirst();
    return q === undefined ? undefined : toQuota(q);
  }

  async readQuota(applicantId: string): Promise<QuotaState | undefined> {
    const q = await this.db
      .selectFrom('intake.voice_quota')
      .selectAll()
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    return q === undefined ? undefined : toQuota(q);
  }

  private async insertSession(trx: Trx, record: NewSessionRecord): Promise<void> {
    await trx
      .insertInto('intake.intake_session')
      .values({
        id: record.id,
        applicant_id: record.applicantId,
        modality: record.modality,
        language: record.language,
        disclosure_ack_at: sql`now()`,
        disclosure_copy_sha256: record.disclosureSha256,
        store_audio: record.storeAudio,
        voice_agent_profile: record.profile,
      })
      .execute();
    if (record.consents.length > 0) {
      await trx
        .insertInto('identity.consent_record')
        .values(
          record.consents.map((c) => ({
            id: this.ids.next(),
            applicant_id: record.applicantId,
            consent_kind: c.kind,
            granted: c.granted,
            copy_key: c.copyKey,
            copy_sha256: c.copySha256,
            locale: c.locale,
          })),
        )
        .execute();
    }
  }

  async createChatSession(
    record: NewSessionRecord,
    dailyCap: number,
    inheritedSessions: number,
  ): Promise<ChatSessionOutcome> {
    return runSerializable(
      this.db,
      async (trx): Promise<ChatSessionOutcome> => {
        const today = await trx
          .selectFrom('intake.intake_session')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('applicant_id', '=', record.applicantId)
          .where('modality', '=', 'TEXT_CHAT')
          .where('created_at', '>=', UTC_DAY_START)
          .executeTakeFirstOrThrow();
        // ENG-T4 §0.3 Item 1: sessions of a deleted account with the same anchor / email count for the same day
        if (Number(today.n) + inheritedSessions >= dailyCap) return 'DAILY_SESSION_CAP';
        await this.insertSession(trx, record);
        return 'CREATED';
      },
      { maxAttempts: 4, label: 'intake.startChatSession' },
    );
  }

  async nextChatTurn(sessionId: string, maxTurns: number): Promise<number | undefined> {
    const r = await this.db
      .updateTable('intake.intake_session')
      .set({ chat_turns: sql`chat_turns + 1` })
      .where('id', '=', sessionId)
      .where('chat_turns', '<', maxTurns)
      .returning('chat_turns')
      .executeTakeFirst();
    return r?.chat_turns;
  }

  async allowlistedHosts(): Promise<Array<{ host: string; allowSubdomains: boolean }>> {
    const rows = await this.db
      .selectFrom('wiki.official_domain_allowlist')
      .select(['host', 'allow_subdomains'])
      .where('active', '=', true)
      .execute();
    return rows.map((r) => ({ host: r.host, allowSubdomains: r.allow_subdomains }));
  }

  async deactivatedHosts(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('wiki.official_domain_allowlist')
      .select('host')
      .where('active', '=', false)
      .execute();
    return rows.map((r) => r.host);
  }

  async acquireVoiceSlot(
    record: NewSessionRecord,
    limits: { maxConcurrent: number; slotTtlSeconds: number },
  ): Promise<SlotAcquisition> {
    try {
      return await runSerializable(
        this.db,
        async (trx): Promise<SlotAcquisition> => {
          // 1. defense in depth: the profile gate (and the <18 acknowledgement) re-asserted in the transaction
          const a = await trx
            .selectFrom('identity.applicant as a')
            .select([
              'a.profile_completed_at',
              'a.minor_notice_ack_at',
              'a.identity_anchor_hmac',
              MINOR_SQL.as('is_minor'),
            ])
            .where('a.id', '=', record.applicantId)
            .executeTakeFirst();
          if (
            a === undefined ||
            a.profile_completed_at === null ||
            (a.is_minor === true && a.minor_notice_ack_at === null)
          ) {
            return { kind: 'PROFILE_INCOMPLETE' };
          }
          // 2. lazily expire this principal's stale slots (applicant OR identity anchor); their reservation stays
          await trx
            .updateTable('intake.voice_slot')
            .set({ released_at: sql`now()`, release_reason: 'EXPIRED' })
            .where('released_at', 'is', null)
            .where('expires_at', '<=', sql<Date>`now()`)
            .where((eb) =>
              eb.or([
                eb('applicant_id', '=', record.applicantId),
                eb('identity_anchor_hmac', '=', a.identity_anchor_hmac),
              ]),
            )
            .execute();
          // 3. quota under a row lock (B5 mint caps)
          const quota = await this.lockQuota(trx, record.applicantId);
          const decision = quota === undefined ? ({ allowed: false } as const) : decideVoiceCall(quota);
          if (quota === undefined || !decision.allowed) return { kind: 'QUOTA_EXHAUSTED' };
          // 4. global concurrency cap (SERIALIZABLE predicate locks make the count exact under races)
          const active = await trx
            .selectFrom('intake.voice_slot')
            .select((eb) => eb.fn.countAll<string>().as('n'))
            .where('released_at', 'is', null)
            .where('expires_at', '>', sql<Date>`now()`)
            .executeTakeFirstOrThrow();
          if (Number(active.n) >= limits.maxConcurrent) return { kind: 'CONCURRENCY' };
          // 5. session + slot (slot id = session id: the opaque correlation id the vendor reports back)
          await this.insertSession(trx, record);
          const slot = await trx
            .insertInto('intake.voice_slot')
            .values({
              id: record.id,
              applicant_id: record.applicantId,
              identity_anchor_hmac: a.identity_anchor_hmac,
              expires_at: sql`now() + make_interval(secs => ${limits.slotTtlSeconds})`,
              call_kind: decision.kind,
              reserved_seconds: decision.maxDurationSeconds,
            })
            .returning('expires_at')
            .executeTakeFirstOrThrow();
          // F-25: the expiry is a durable timer in the SAME transaction (fresh dedupe key: nothing on due_timer is read, so the
          // 50-way slot race stays 1 x 201 / 49 x 429 with exactly one timer row). The reconciler stays the backstop for pre-0017 slots.
          await scheduleTimerIn(trx, this.ids, {
            kind: 'VOICE_SESSION_TIMEOUT',
            dedupeKey: voiceTimeoutKey(record.id),
            targetId: record.id,
            runAt: slot.expires_at,
          });
          // V1: reserve the call NOW (calls + worst-case seconds on the quota, worst-case USD on the call budget)
          const next = reserveCall(quota, decision.kind, decision.maxDurationSeconds);
          await trx
            .updateTable('intake.voice_quota')
            .set({
              calls_used: next.callsUsed,
              seconds_used: next.secondsUsed,
              retry_used: next.retryUsed,
              paid_bonus_used: next.paidBonusUsed,
              updated_at: sql`now()`,
            })
            .where('applicant_id', '=', record.applicantId)
            .execute();
          const rate = await this.voiceMinuteRateIn(trx);
          await this.econ.openBudgetIn(trx, {
            callKey: voiceCallKey(record.id),
            route: VOICE_ROUTE,
            capUsd: VOICE_CALL_CAP_USD,
            reservedUsd: voicePlatformUsd(decision.maxDurationSeconds, rate),
          });
          const stored = await trx
            .selectFrom('intake.intake_session')
            .select('voice_agent_profile')
            .where('id', '=', record.id)
            .executeTakeFirstOrThrow();
          return {
            kind: 'ACQUIRED',
            slotExpiresAt: slot.expires_at,
            maxDurationSeconds: decision.maxDurationSeconds,
            storedProfile: stored.voice_agent_profile as VoiceAgentProfile,
            callKind: decision.kind,
          };
        },
        { maxAttempts: 4, label: 'intake.acquireVoiceSlot' },
      );
    } catch (error) {
      if (pgErrorCode(error) === UNIQUE_VIOLATION) return { kind: 'SLOT_HELD' };
      if (error instanceof TxRetriesExhaustedError) return { kind: 'RETRIES_EXHAUSTED' };
      throw error;
    }
  }

  async releaseAfterMintFailure(sessionId: string): Promise<void> {
    await runTx(this.db, 'DEFAULT', async (trx) => {
      const slot = await trx
        .updateTable('intake.voice_slot')
        .set({ released_at: sql`now()`, release_reason: 'MINT_FAILED', reconciled_at: sql`now()` })
        .where('id', '=', sessionId)
        .where('released_at', 'is', null)
        .returning(['applicant_id', 'call_kind', 'reserved_seconds'])
        .executeTakeFirst();
      if (slot !== undefined && slot.call_kind !== null && slot.reserved_seconds !== null) {
        // no call happened: the reservation is refunded exactly
        const quota = await this.lockQuota(trx, slot.applicant_id);
        if (quota !== undefined) {
          const next = refundCall(quota, slot.call_kind as CallKind, slot.reserved_seconds);
          await trx
            .updateTable('intake.voice_quota')
            .set({
              calls_used: next.callsUsed,
              seconds_used: next.secondsUsed,
              retry_used: next.retryUsed,
              paid_bonus_used: next.paidBonusUsed,
              updated_at: sql`now()`,
            })
            .where('applicant_id', '=', slot.applicant_id)
            .execute();
        }
        await this.econ.releaseIn(trx, voiceCallKey(sessionId));
      }
      await trx
        .updateTable('intake.intake_session')
        .set({ status: 'ABANDONED', ended_reason: 'MINT_FAILED' })
        .where('id', '=', sessionId)
        .execute();
    });
  }

  private sessionQuery() {
    return this.db
      .selectFrom('intake.intake_session as s')
      .leftJoin('intake.voice_slot as v', 'v.id', 's.id')
      .select([
        's.id',
        's.applicant_id',
        's.modality',
        's.language',
        's.status',
        's.voice_agent_profile',
        's.store_audio',
        's.provider_conversation_id',
        's.duration_seconds',
        sql<boolean | null>`(v.released_at IS NULL AND v.expires_at > now())`.as('slot_active'),
      ]);
  }

  async findSession(applicantId: string, sessionId: string): Promise<SessionRow | undefined> {
    const r = await this.sessionQuery()
      .where('s.id', '=', sessionId)
      .where('s.applicant_id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined ? undefined : toSession(r);
  }

  async findSessionById(sessionId: string): Promise<SessionRow | undefined> {
    const r = await this.sessionQuery().where('s.id', '=', sessionId).executeTakeFirst();
    return r === undefined ? undefined : toSession(r);
  }

  async findSessionByConversation(conversationId: string): Promise<SessionRow | undefined> {
    const r = await this.sessionQuery()
      .where('s.provider_conversation_id', '=', conversationId)
      .executeTakeFirst();
    return r === undefined ? undefined : toSession(r);
  }

  async openUnattributedCall(
    conversationId: string,
    chargeExtraCallToSlot: string | undefined,
  ): Promise<UnattributedOpened> {
    return runTx(this.db, 'DEFAULT', async (trx): Promise<UnattributedOpened> => {
      // the call budget row is the idempotency gate: a replayed webhook never charges the extra call twice
      const opened = await this.econ.openBudgetIn(trx, {
        callKey: unattributedCallKey(conversationId),
        route: VOICE_ROUTE,
        capUsd: VOICE_CALL_CAP_USD,
        reservedUsd: 0,
      });
      if (!opened) return { firstSeen: false, extraCallCharged: false };
      if (chargeExtraCallToSlot === undefined) return { firstSeen: true, extraCallCharged: false };
      const slot = await trx
        .selectFrom('intake.voice_slot')
        .select('applicant_id')
        .where('id', '=', chargeExtraCallToSlot)
        .executeTakeFirst();
      const quota = slot === undefined ? undefined : await this.lockQuota(trx, slot.applicant_id);
      if (slot === undefined || quota === undefined) return { firstSeen: true, extraCallCharged: false };
      const next = chargeExtraCall(quota);
      await trx
        .updateTable('intake.voice_quota')
        .set({ calls_used: next.callsUsed, seconds_used: next.secondsUsed, updated_at: sql`now()` })
        .where('applicant_id', '=', slot.applicant_id)
        .execute();
      return { firstSeen: true, extraCallCharged: true };
    });
  }

  async bindConversation(sessionId: string, conversationId: string): Promise<BindOutcome> {
    try {
      return await runTx(this.db, 'DEFAULT', async (trx): Promise<BindOutcome> => {
        const s = await trx
          .selectFrom('intake.intake_session')
          .select(['modality', 'status', 'provider_conversation_id'])
          .where('id', '=', sessionId)
          .forUpdate()
          .executeTakeFirst();
        if (s === undefined || s.modality !== 'WEBRTC_VOICE' || s.status === 'ABANDONED') return 'INACTIVE';
        if (s.provider_conversation_id === conversationId) return 'ALREADY_BOUND';
        if (s.provider_conversation_id !== null) return 'MISMATCH';
        await trx
          .updateTable('intake.intake_session')
          .set({ provider_conversation_id: conversationId })
          .where('id', '=', sessionId)
          .execute();
        await trx
          .updateTable('intake.voice_slot')
          .set({ conversation_id: conversationId })
          .where('id', '=', sessionId)
          .where('conversation_id', 'is', null)
          .execute();
        return 'BOUND';
      });
    } catch (error) {
      // the conversation id already belongs to another session
      if (pgErrorCode(error) === UNIQUE_VIOLATION) return 'MISMATCH';
      throw error;
    }
  }

  async upsertSlots(
    applicantId: string,
    sessionId: string,
    slots: ReadonlyArray<{ key: SlotKey; value: unknown }>,
    source: 'STT' | 'CHAT' | 'USER_EDITED',
  ): Promise<void> {
    const byKey = new Map<SlotKey, unknown>();
    for (const s of slots) byKey.set(s.key, s.value); // last write wins within one batch
    if (byKey.size === 0) return;
    const rows = [...byKey].map(
      ([key, value]) =>
        sql`(${applicantId}::uuid, ${key}, ${JSON.stringify(value)}::jsonb, ${source}, ${sessionId}::uuid, now())`,
    );
    // GR-AI-031 precedence invariant, verbatim from ENG-T3 §4.3
    await sql`
      INSERT INTO intake.slot_value (applicant_id, slot_key, value_json, source, session_id, updated_at)
      VALUES ${sql.join(rows)}
      ON CONFLICT (applicant_id, slot_key) DO UPDATE
        SET value_json = EXCLUDED.value_json, source = EXCLUDED.source,
            session_id = EXCLUDED.session_id, updated_at = EXCLUDED.updated_at
        WHERE intake.slot_value.source <> 'USER_EDITED' OR EXCLUDED.source = 'USER_EDITED'`.execute(this.db);
  }

  async listSlots(applicantId: string): Promise<StoredSlot[]> {
    const rows = await this.db
      .selectFrom('intake.slot_value')
      .select(['slot_key', 'value_json', 'source'])
      .where('applicant_id', '=', applicantId)
      .orderBy('slot_key')
      .execute();
    return rows.map((r) => ({
      key: r.slot_key as SlotKey,
      value: r.value_json,
      source: r.source as StoredSlot['source'],
    }));
  }

  async completeIntake(args: {
    applicantId: string;
    sessionId: string;
    profile: AcademicProfileValues;
    completenessPct: number;
    matches: readonly ProgramMatch[];
  }): Promise<CompletionResult> {
    const p = args.profile;
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const session = await trx
        .updateTable('intake.intake_session')
        .set({ status: 'COMPLETED' })
        .where('id', '=', args.sessionId)
        .where('applicant_id', '=', args.applicantId)
        .where('status', '=', 'ACTIVE')
        .returning('id')
        .executeTakeFirst();
      if (session === undefined) throw new ApiError('STATE_CONFLICT', 'session is no longer active');
      const values = {
        diploma_country: p.diplomaCountry,
        diploma_type: p.diplomaType,
        years_of_schooling: p.yearsOfSchooling,
        diploma_status: p.diplomaStatus,
        expected_diploma_month: p.expectedDiplomaMonth,
        prior_instruction_language: p.priorInstructionLanguage,
        prior_emi_pct: p.priorEmiPct,
        prior_field_code: p.priorFieldCode,
        gpa_normalized_100: String(p.gpaNormalized100),
        math_grade_100: p.mathGrade100 === null ? null : String(p.mathGrade100),
        target_degree: p.targetDegree,
        target_season: p.targetSeason,
        target_fields_json: JSON.stringify(p.targetFields),
        preferred_countries_json: JSON.stringify(p.preferredCountries),
        instruction_languages_json: JSON.stringify(p.instructionLanguages),
        annual_budget_eur: p.annualBudgetEur,
        open_to_scholarships: p.openToScholarships,
        household_income_under_25k_eur: p.householdIncomeUnder25kEur,
        monthly_living_budget_eur: p.monthlyLivingBudgetEur,
        exams_json: JSON.stringify(p.exams),
        unstructured_preferences_json: JSON.stringify(p.unstructuredPreferences),
        completeness_pct: args.completenessPct,
      };
      const profile = await trx
        .insertInto('intake.academic_profile')
        .values({ applicant_id: args.applicantId, ...values })
        .onConflict((oc) =>
          oc.column('applicant_id').doUpdateSet({
            ...values,
            profile_version: sql`intake.academic_profile.profile_version + 1`,
            confirmed_at: sql`now()`,
            updated_at: sql`now()`,
          }),
        )
        .returning('profile_version')
        .executeTakeFirstOrThrow();
      const matchCount = await insertEligibilityMatches(trx, this.ids, {
        applicantId: args.applicantId,
        profileVersion: profile.profile_version,
        matches: args.matches,
      });
      await trx
        .updateTable('identity.applicant')
        .set({ status: 'PROFILE_READY' })
        .where('id', '=', args.applicantId)
        .where('status', '<>', 'ACTIVE_APPLICANT')
        .execute();
      return { profileVersion: profile.profile_version, matchCount };
    });
  }

  async applyPostCall(
    slotId: string,
    durationSeconds: number,
    endedReason: EndedReason,
    mode: ReconcileMode,
  ): Promise<PostCallApplied> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const slot = await trx
        .selectFrom('intake.voice_slot as v')
        .innerJoin('intake.intake_session as s', 's.id', 'v.id')
        .select(['v.applicant_id', 'v.reserved_seconds', 'v.reconciled_at', 's.voice_agent_profile'])
        .where('v.id', '=', slotId)
        .forUpdate()
        .executeTakeFirst();
      if (slot === undefined) throw new Error('post-call for an unknown voice slot');
      const profile = slot.voice_agent_profile as VoiceAgentProfile;
      const reserved = slot.reserved_seconds ?? 0;
      const actual = Math.max(0, Math.round(durationSeconds));
      const charged = mode === 'VERIFIED' ? actual : Math.max(reserved, actual);
      if (slot.reconciled_at !== null) return { applied: false, profile, chargedSeconds: charged };
      await trx
        .updateTable('intake.intake_session')
        .set({ duration_seconds: actual, ended_reason: endedReason })
        .where('id', '=', slotId)
        .where('duration_seconds', 'is', null)
        .execute();
      await trx
        .updateTable('intake.voice_slot')
        .set({ released_at: sql`coalesce(released_at, now())`, reconciled_at: sql`now()` })
        .where('id', '=', slotId)
        .execute();
      await trx
        .updateTable('intake.voice_slot')
        .set({ release_reason: mode === 'VERIFIED' ? 'POST_CALL' : 'EXPIRED' })
        .where('id', '=', slotId)
        .where('release_reason', 'is', null)
        .execute();
      const quota = await this.lockQuota(trx, slot.applicant_id);
      if (quota !== undefined) {
        const next = reconcileCall(quota, reserved, actual, mode);
        await trx
          .updateTable('intake.voice_quota')
          .set({ seconds_used: next.secondsUsed, updated_at: sql`now()` })
          .where('applicant_id', '=', slot.applicant_id)
          .execute();
      }
      // the worst-case USD reservation is released; the metering step books the actual spend
      await this.econ.releaseIn(trx, voiceCallKey(slotId));
      return { applied: true, profile, chargedSeconds: charged };
    });
  }

  async recordVendorAudio(
    conversationId: string,
    facts: { present: boolean; deleted: boolean },
  ): Promise<void> {
    await this.db
      .updateTable('intake.intake_session')
      .set({
        vendor_audio_checked_at: sql`now()`,
        vendor_audio_present: facts.present,
        vendor_deleted_at: facts.deleted ? sql`now()` : null,
      })
      .where('provider_conversation_id', '=', conversationId)
      .execute();
  }

  /** The idempotent CAS of one slot's expiry (the `VOICE_SESSION_TIMEOUT` handler): `true` when this call released it. */
  async expireSlot(slotId: string): Promise<boolean> {
    const rows = await this.db
      .updateTable('intake.voice_slot')
      .set({ released_at: sql`now()`, release_reason: 'EXPIRED' })
      .where('id', '=', slotId)
      .where('released_at', 'is', null)
      .where('expires_at', '<=', sql<Date>`now()`)
      .returning('id')
      .execute();
    return rows.length > 0;
  }

  /**
   * The reconciler's backstop for slots the `VOICE_SESSION_TIMEOUT` timer did not release (pre-0017 slots, a lost timer): only slots overdue by
   * more than `graceSeconds`, so the timer (which fires on the same 60 s sweep) wins the race and the release reason stays attributable.
   */
  async expireOverdueSlots(graceSeconds = 120): Promise<number> {
    const rows = await this.db
      .updateTable('intake.voice_slot')
      .set({ released_at: sql`now()`, release_reason: 'EXPIRED' })
      .where('released_at', 'is', null)
      .where('expires_at', '<=', sql<Date>`now() - make_interval(secs => ${graceSeconds})`)
      .returning('id')
      .execute();
    return rows.length;
  }

  async unreconciledExpiredSlots(graceSeconds: number): Promise<ExpiredSlot[]> {
    const rows = await this.db
      .selectFrom('intake.voice_slot as v')
      .innerJoin('intake.intake_session as s', 's.id', 'v.id')
      .select([
        'v.id',
        'v.acquired_at',
        'v.expires_at',
        'v.conversation_id',
        'v.reserved_seconds',
        's.voice_agent_profile',
      ])
      .where('v.release_reason', '=', 'EXPIRED')
      .where('v.reconciled_at', 'is', null)
      .where('v.expires_at', '<=', sql<Date>`now() - make_interval(secs => ${graceSeconds})`)
      .orderBy('v.expires_at')
      .limit(200)
      .execute();
    return rows.map((r) => ({
      slotId: r.id,
      profile: r.voice_agent_profile as VoiceAgentProfile,
      acquiredAt: r.acquired_at,
      expiresAt: r.expires_at,
      conversationId: r.conversation_id,
      reservedSeconds: r.reserved_seconds ?? 0,
    }));
  }

  async markReconciledWithoutConversation(slotId: string): Promise<void> {
    await runTx(this.db, 'DEFAULT', async (trx) => {
      await trx
        .updateTable('intake.voice_slot')
        .set({ reconciled_at: sql`now()` })
        .where('id', '=', slotId)
        .where('reconciled_at', 'is', null)
        .execute();
      await trx
        .updateTable('intake.intake_session')
        .set({ ended_reason: 'NO_VENDOR_CONVERSATION' })
        .where('id', '=', slotId)
        .where('ended_reason', 'is', null)
        .execute();
      await this.econ.releaseIn(trx, voiceCallKey(slotId));
    });
  }

  async pendingVendorDeletions(olderThanSeconds: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('intake.intake_session as s')
      .innerJoin('intake.voice_slot as v', 'v.id', 's.id')
      .select('s.provider_conversation_id')
      .where('s.voice_agent_profile', '=', 'NO_AUDIO')
      .where('s.provider_conversation_id', 'is not', null)
      .where('s.vendor_deleted_at', 'is', null)
      .where('v.reconciled_at', '<=', sql<Date>`now() - make_interval(secs => ${olderThanSeconds})`)
      .limit(200)
      .execute();
    return rows.map((r) => r.provider_conversation_id).filter((c): c is string => c !== null);
  }

  async voiceMinuteRate(): Promise<number> {
    return this.voiceMinuteRateIn(this.db);
  }

  private voiceMinuteRateIn(db: Database | Trx): Promise<number> {
    return this.econ.rateIn(db, {
      provider: 'elevenlabs',
      modelOrSku: 'agents-standard',
      unit: 'VOICE_MINUTE',
    });
  }

  async meterVoice(callKey: string, rows: readonly VoiceLedgerRow[]): Promise<number> {
    await this.econ.meterIn(
      this.db,
      rows.map((r) => ({
        idempotencyKey: r.idempotencyKey,
        callKey: r.callKey,
        subsystem: 'VOICE' as const,
        route: VOICE_ROUTE,
        provider: r.provider,
        family: r.family,
        modelOrSku: r.modelOrSku,
        promptId: 'none',
        promptVersion: '0',
        promptHash: VOICE_PROMPT_HASH,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: r.costUsd,
        latencyMs: r.latencyMs,
        outcome: 'OK' as const,
        costBasis: r.costBasis,
      })),
    );
    return this.econ.callTotalIn(this.db, callKey);
  }

  // ---- ENG-T4 §0.3 Item 1: 180-day anti-abuse tombstones (chat side; the voice side is the DB trigger) ---------

  async chatInheritance(applicantId: string): Promise<ChatInheritance> {
    const { rows } = await sql<{ sessions: number | null; spend: string | null }>`
      SELECT max(t.chat_sessions_today)::int AS sessions, max(t.chat_spend_usd_today)::text AS spend
        FROM identity.applicant a
        JOIN intake.quota_tombstone t
          ON (t.signal_kind = 'ANCHOR' AND t.signal_hmac = a.identity_anchor_hmac)
          OR (t.signal_kind = 'EMAIL' AND t.signal_hmac = a.email_canonical_hmac)
       WHERE a.id = ${applicantId}::uuid AND t.expires_at > now() AND t.chat_day_utc = ${UTC_TODAY}`.execute(
      this.db,
    );
    const r = rows[0];
    return { sessions: r?.sessions ?? 0, spendUsd: Number(r?.spend ?? 0) };
  }

  async recordChatTombstone(applicantId: string, dailyBudgetKey: string): Promise<boolean> {
    const gate = await this.readGate(applicantId);
    if (gate === undefined) return false;
    const inherited = await this.chatInheritance(applicantId);
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const own = await trx
        .selectFrom('intake.intake_session')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('applicant_id', '=', applicantId)
        .where('modality', '=', 'TEXT_CHAT')
        .where('created_at', '>=', UTC_DAY_START)
        .executeTakeFirstOrThrow();
      const sessions = Math.min(32_767, Number(own.n) + inherited.sessions);
      const spend = (await this.econ.heldIn(trx, dailyBudgetKey)) + inherited.spendUsd;
      if (sessions === 0 && spend === 0) return false;
      await sql`SELECT intake.record_chat_tombstone_spend(
          ${gate.identityAnchorHmac}::char(64), ${gate.emailCanonicalHmac}::char(64), ${UTC_TODAY},
          ${sessions}::smallint, ${Math.min(spend, 9_999).toFixed(6)}::numeric(10,6))`.execute(trx);
      // the day's spend now lives in the tombstone: the anchor-keyed budget restarts at 0, so a later account on the
      // same anchor counts it exactly once (through the tombstone)
      await this.econ.releaseIn(trx, dailyBudgetKey);
      return true;
    });
  }

  async purgeExpiredTombstones(): Promise<number> {
    const { rows } = await sql<{
      n: number;
    }>`SELECT intake.purge_expired_quota_tombstones() AS n`.execute(this.db);
    return rows[0]?.n ?? 0;
  }

  async vendorPurgeTargets(applicantId: string): Promise<VendorPurgeTarget[]> {
    const rows = await this.db
      .selectFrom('intake.voice_slot as v')
      .innerJoin('intake.intake_session as s', 's.id', 'v.id')
      .select([
        'v.id',
        'v.acquired_at',
        'v.expires_at',
        's.provider_conversation_id',
        's.voice_agent_profile',
      ])
      .where('v.applicant_id', '=', applicantId)
      .where('s.vendor_deleted_at', 'is', null)
      .where((eb) => eb.or([eb('v.release_reason', 'is', null), eb('v.release_reason', '<>', 'MINT_FAILED')]))
      .execute();
    return rows.map((r): VendorPurgeTarget =>
      r.provider_conversation_id !== null
        ? { kind: 'CONVERSATION', conversationId: r.provider_conversation_id }
        : {
            kind: 'SLOT_WINDOW',
            slotId: r.id,
            profile: r.voice_agent_profile as VoiceAgentProfile,
            acquiredAt: r.acquired_at.toISOString(),
            expiresAt: r.expires_at.toISOString(),
          },
    );
  }
}
