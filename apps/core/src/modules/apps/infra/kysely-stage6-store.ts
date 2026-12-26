import type { Locale } from '@prometheus/contracts';
import { isLocale } from '@prometheus/copy';
import { runTx, type Database, type DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import { lineHandlingClass } from '../../requirements/index.js';
import { appendAttestationIn, type FieldDigester } from '../../compliance/index.js';
import type {
  ApplicationRecord,
  ChecklistLine,
  DecisionResult,
  LatestDocument,
  PackItem,
  PackResult,
  PortalCheckPort,
  RemindersResult,
  Stage6Store,
  SubmitEvidence,
  SubmitInput,
  SubmitResult,
} from '../app/stage6-ports.js';
import { countOpenMandatoryIn, syncReadinessIn } from './checklist-store.js';
import { retentionPurgeAfter } from '../domain/retention.js';
import { cancelTimersIn, lockApplicationForPackIn, scheduleTimerIn } from './kysely-apps-store.js';

type Trx = Transaction<DB>;

const DAY_MS = 86_400_000;
/** The first check-in after a submission; `apps.guard_application_ops` lets the ops-api arm one at most 8 days ahead. */
export const PORTAL_CHECK_MS = 7 * DAY_MS;

/**
 * Stage 6 over `app_core` (ENG-T5 5.4, TECH_CONSULT-9 M2): non-commerce transactions, never L0 / L1 / L2. Order of every writer:
 * L4 (`lockApplicationForPackIn`: the application FOR UPDATE, THEN a plain read of an open SWAP_DELTA, so exactly one of
 * {the pack locks the swap, the delta order is created} wins) -> checks -> writes -> the WORM append LAST.
 */
export class KyselyStage6Store implements Stage6Store, PortalCheckPort {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly now: () => Date,
    private readonly digester: FieldDigester,
  ) {}

  async list(applicantId: string): Promise<readonly ApplicationRecord[]> {
    const rows = await this.db
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const out: ApplicationRecord[] = [];
    for (const r of rows) {
      const d = await this.detail(applicantId, r.id);
      if (d !== undefined) out.push(d);
    }
    return out;
  }

  async detail(applicantId: string, applicationId: string): Promise<ApplicationRecord | undefined> {
    const a = await this.db
      .selectFrom('apps.application as a')
      .leftJoin('apps.compiled_blueprint as b', 'b.id', 'a.compiled_blueprint_id')
      .innerJoin('wiki.program as p', 'p.id', 'a.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
      .select([
        'a.id',
        'a.status',
        'a.program_id',
        'a.program_season_spec_id',
        'p.name_en as program_name',
        'u.name_en as university_name',
        'a.admission_season',
        'a.eligibility_verdict',
        'a.eligibility_reasons_json',
        'a.portal_url',
        'a.sends_email_notifications',
        'a.swap_locked_at',
        'a.portal_reminders_enabled',
        'a.submitted_at',
        'a.official_deadline_at',
        'a.decision_outcome',
        'b.payload_json',
      ])
      .where('a.id', '=', applicationId)
      .where('a.applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (a === undefined) return undefined;
    const items = await this.db
      .selectFrom('apps.checklist_item as c')
      .leftJoin('vault.document as d', 'd.id', 'c.linked_document_id')
      .select([
        'c.id',
        'c.slot_group_id',
        'c.requirement_code',
        'c.is_mandatory',
        'c.status',
        'c.constraints_json',
        'c.due_at',
        'c.phase',
        'd.id as document_id',
        'd.mime',
        'd.size_bytes',
        'd.sha256',
        'd.out_sha256',
        'd.pades_present',
        'd.clean_blob',
      ])
      .where('c.application_id', '=', applicationId)
      .orderBy('c.requirement_code')
      .execute();
    const latest = await this.latestDocuments(
      applicantId,
      items.map((i) => i.slot_group_id),
    );
    // R1b N-Z: a slot group spans applications, and the upload gate (`slotProfile`) judges it over EVERY checklist item bound to it: the read does the same, never over this application's lines alone
    const slotPhases = new Map<string, string[]>();
    const slotIds = [...new Set(items.map((i) => i.slot_group_id))];
    if (slotIds.length > 0) {
      const bound = await this.db
        .selectFrom('apps.checklist_item')
        .select(['slot_group_id', 'phase'])
        .where('slot_group_id', 'in', slotIds)
        .execute();
      for (const b of bound)
        slotPhases.set(b.slot_group_id, [...(slotPhases.get(b.slot_group_id) ?? []), b.phase]);
    }
    const spec = await this.db
      .selectFrom('wiki.program_season_spec')
      .select('citations_json')
      .where('id', '=', a.program_season_spec_id)
      .executeTakeFirst();
    const reasons: unknown = a.eligibility_reasons_json;
    const citations: unknown = spec?.citations_json;
    return {
      id: a.id,
      status: a.status,
      program_id: a.program_id,
      program_name: a.program_name,
      university_name: a.university_name,
      admission_season: a.admission_season,
      eligibility_verdict: a.eligibility_verdict,
      eligibility_reasons: Array.isArray(reasons)
        ? reasons.filter((x): x is string => typeof x === 'string')
        : [],
      blueprint: a.payload_json,
      citations: Array.isArray(citations) ? (citations as unknown[]) : [],
      checklist: items.map((i): ChecklistLine => ({
        id: i.id,
        slot_group_id: i.slot_group_id,
        requirement_code: i.requirement_code,
        is_mandatory: i.is_mandatory,
        status: i.status,
        constraints:
          typeof i.constraints_json === 'object' &&
          i.constraints_json !== null &&
          !Array.isArray(i.constraints_json)
            ? (i.constraints_json as Record<string, unknown>)
            : {},
        due_at: i.due_at?.toISOString() ?? null,
        phase: i.phase,
        // the class is decided over EVERY line of the slot (a health slot is in-person only when all of its items are ON_ARRIVAL), exactly as the upload gate decides it
        handling: lineHandlingClass(i.requirement_code, slotPhases.get(i.slot_group_id) ?? []),
        latest_document: latest.get(i.slot_group_id) ?? null,
        document:
          i.document_id === null
            ? null
            : {
                id: i.document_id,
                mime: i.mime ?? 'application/pdf',
                size_bytes: Number(i.size_bytes ?? 0),
                sha256: i.out_sha256 ?? i.sha256,
                pades_present: i.pades_present === true,
                cleanKey: i.clean_blob,
              },
      })),
      portal_url: a.portal_url,
      sends_email_notifications: a.sends_email_notifications,
      swap_locked_at: a.swap_locked_at?.toISOString() ?? null,
      portal_reminders_enabled: a.portal_reminders_enabled,
      submitted_at: a.submitted_at?.toISOString() ?? null,
      official_deadline_at: a.official_deadline_at?.toISOString() ?? null,
      decision_outcome: a.decision_outcome,
    };
  }

  /** The newest document of each slot group, whatever its state (scoped to the applicant). */
  private async latestDocuments(
    applicantId: string,
    slotGroupIds: readonly string[],
  ): Promise<ReadonlyMap<string, LatestDocument>> {
    if (slotGroupIds.length === 0) return new Map();
    const { rows } = await sql<{
      slot_group_id: string;
      id: string;
      validation_status: string;
      reason_codes: string[];
      mime: string;
      size_bytes: string;
      created_at: Date;
    }>`SELECT DISTINCT ON (d.slot_group_id) d.slot_group_id, d.id, d.validation_status, f.reason_codes, d.mime, d.size_bytes::text AS size_bytes, d.created_at
         FROM vault.document d
         -- the reason codes are the vault's own view of its report: no other module names the report column
         JOIN vault.document_issue_facts_v f ON f.document_id = d.id
        WHERE d.applicant_id = ${applicantId}::uuid AND d.slot_group_id = ANY (${[...new Set(slotGroupIds)]}::uuid[])
        ORDER BY d.slot_group_id, d.created_at DESC, d.id DESC`.execute(this.db);
    return new Map(
      rows.map((r) => [
        r.slot_group_id,
        {
          id: r.id,
          validation_status: r.validation_status,
          reason_codes: r.reason_codes,
          mime: r.mime,
          size_bytes: Number(r.size_bytes),
          created_at: r.created_at.toISOString(),
        },
      ]),
    );
  }

  lockForPack(applicantId: string, applicationId: string): Promise<PackResult> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx): Promise<PackResult> => {
        const lock = await lockApplicationForPackIn(trx, applicationId);
        if (lock === undefined || lock.applicantId !== applicantId) return { kind: 'NOT_FOUND' };
        if (lock.status !== 'READY_TO_SUBMIT') return { kind: 'WRONG_STATUS', status: lock.status };
        if (lock.openSwapDelta && lock.swapLockedAt === null) return { kind: 'OPEN_SWAP_DELTA' };
        // the pack is built from VALIDATED items only: an item that regressed since READY_TO_SUBMIT demotes the application and
        // refuses the pack (reviewer M-2); a swap already locked is a frozen pack and is not re-judged
        if (lock.swapLockedAt === null) {
          const open = await countOpenMandatoryIn(trx, applicationId);
          if (open > 0) {
            await syncReadinessIn(trx, applicationId);
            return { kind: 'CHECKLIST_OPEN', open };
          }
        }
        const locked = await trx
          .updateTable('apps.application')
          .set({ swap_locked_at: sql<Date>`coalesce(swap_locked_at, now())`, updated_at: sql`now()` })
          .where('id', '=', applicationId)
          .returning('swap_locked_at')
          .executeTakeFirstOrThrow();
        return {
          kind: 'LOCKED',
          swapLockedAt: locked.swap_locked_at ?? this.now(),
          firstLock: lock.swapLockedAt === null,
          items: await this.packItemsIn(trx, applicationId),
        };
      },
      { lockTimeoutMs: 5000, retry: { maxAttempts: 3, backoffMs: 20 }, label: 'stage6-pack' },
    );
  }

  private async packItemsIn(trx: Trx, applicationId: string): Promise<PackItem[]> {
    const rows = await trx
      .selectFrom('apps.checklist_item as c')
      .innerJoin('vault.document as d', 'd.id', 'c.linked_document_id')
      .select([
        'c.requirement_code',
        'd.id',
        'd.mime',
        'd.size_bytes',
        'd.sha256',
        'd.out_sha256',
        'd.pades_present',
        'd.clean_blob',
      ])
      .where('c.application_id', '=', applicationId)
      .where('c.status', '=', 'VALIDATED')
      .orderBy('c.requirement_code')
      .execute();
    return rows.flatMap((r) =>
      r.clean_blob === null
        ? []
        : [
            {
              requirement_code: r.requirement_code,
              document_id: r.id,
              mime: r.mime,
              size_bytes: Number(r.size_bytes),
              sha256: r.out_sha256 ?? r.sha256,
              pades_present: r.pades_present,
              cleanKey: r.clean_blob,
            },
          ],
    );
  }

  markSubmitted(
    applicantId: string,
    applicationId: string,
    input: SubmitInput,
    evidence: SubmitEvidence,
  ): Promise<SubmitResult> {
    return runTx(
      this.db,
      'DEFAULT',
      (trx) => this.markSubmittedIn(trx, applicantId, applicationId, input, evidence),
      { lockTimeoutMs: 5000, retry: { maxAttempts: 3, backoffMs: 20 }, label: 'stage6-submit' },
    );
  }

  /**
   * The submission itself, inside the CALLER's transaction: the student's own route runs it in `markSubmitted`'s, the admin plane's `mark-submitted` runs it in the admin's
   * (so its audit row and the WORM attestation commit together). The gates, the writes and the append-last order are one definition.
   */
  async markSubmittedIn(
    trx: Trx,
    applicantId: string,
    applicationId: string,
    input: SubmitInput,
    evidence: SubmitEvidence,
  ): Promise<SubmitResult> {
    const lock = await lockApplicationForPackIn(trx, applicationId);
    if (lock === undefined || lock.applicantId !== applicantId) return { kind: 'NOT_FOUND' };
    if (lock.status !== 'READY_TO_SUBMIT' && lock.status !== 'COLLECTING_DOCS')
      return { kind: 'WRONG_STATUS', status: lock.status };
    if (lock.openSwapDelta && lock.swapLockedAt === null) return { kind: 'OPEN_SWAP_DELTA' };
    const open = await countOpenMandatoryIn(trx, applicationId);
    if (open > 0) return { kind: 'CHECKLIST_OPEN', open };
    if (input.receiptDocumentId !== undefined) {
      const receipt = await trx
        .selectFrom('vault.document')
        .select('id')
        .where('id', '=', input.receiptDocumentId)
        .where('applicant_id', '=', applicantId)
        .executeTakeFirst();
      if (receipt === undefined) return { kind: 'RECEIPT_NOT_FOUND' };
    }
    const at = this.now();
    const person = await trx
      .selectFrom('identity.applicant')
      .select('preferred_language')
      .where('id', '=', applicantId)
      .executeTakeFirst();
    // the locale of the text the student saw, when they ticked it; otherwise their profile language
    const locale: Locale =
      input.confirmation?.locale ??
      (person !== undefined && isLocale(person.preferred_language) ? person.preferred_language : 'en');
    const app = await trx
      .updateTable('apps.application')
      .set({
        status: 'SUBMITTED',
        submitted_at: at,
        swap_locked_at: sql<Date>`coalesce(swap_locked_at, ${at})`,
        external_application_ref: input.externalApplicationRef ?? null,
        receipt_document_id: input.receiptDocumentId ?? null,
        updated_at: sql`now()`,
      })
      .where('id', '=', applicationId)
      .returning([
        'order_id',
        'matched_profile_snapshot_json',
        'sends_email_notifications',
        'portal_reminders_enabled',
      ])
      .executeTakeFirstOrThrow();
    await cancelTimersIn(trx, applicationId, ['DEADLINE_14D', 'DEADLINE_72H', 'APP_DEADLINE']);
    const remind = !app.sends_email_notifications && app.portal_reminders_enabled;
    if (remind) await this.armPortalCheckIn(trx, applicationId, 1, at);
    // the WORM append is the LAST write: nothing after it can fail the transaction for a reason the chain would remember
    await appendAttestationIn(trx, this.digester, {
      id: this.ids.next(),
      orderId: app.order_id,
      kind: 'STAGE6_SUBMITTED',
      items: [
        {
          application_id: applicationId,
          snapshot_digest: this.digester.digest(
            'matched_profile_snapshot',
            app.matched_profile_snapshot_json ?? null,
          ),
          confirmation_copy_key: input.confirmation?.copyKey ?? null,
          confirmation_text_sha256: input.confirmation?.copySha256 ?? null,
          external_application_ref_digest:
            input.externalApplicationRef === undefined
              ? null
              : this.digester.digest('external_application_ref', input.externalApplicationRef),
        },
      ],
      locale,
      signedAtUtc: at,
      clientIp: evidence.clientIp,
      userAgent: evidence.userAgent,
      cardholderEmail: null,
      guardianName: null,
      guardianEmail: null,
      vos55EmailDeliveredAt: null,
    });
    return { kind: 'SUBMITTED', submittedAt: at, remindersScheduled: remind };
  }

  async portalCheckState(applicationId: string): Promise<{ readonly wanted: boolean } | undefined> {
    const a = await this.db
      .selectFrom('apps.application')
      .select(['status', 'portal_reminders_enabled', 'sends_email_notifications'])
      .where('id', '=', applicationId)
      .executeTakeFirst();
    if (a === undefined) return undefined;
    return { wanted: a.status === 'SUBMITTED' && a.portal_reminders_enabled && !a.sends_email_notifications };
  }

  async rearmPortalCheck(applicationId: string, n: number, from: Date): Promise<boolean> {
    return runTx(this.db, 'DEFAULT', (trx) => this.armPortalCheckIn(trx, applicationId, n, from));
  }

  /** `true` when this call created reminder `n` (a repeat of the same arm creates nothing). */
  private async armPortalCheckIn(trx: Trx, applicationId: string, n: number, from: Date): Promise<boolean> {
    const runAt = new Date(from.getTime() + PORTAL_CHECK_MS);
    const created = await scheduleTimerIn(trx, this.ids, {
      kind: 'PORTAL_CHECK_7D',
      dedupeKey: `portal-check:${applicationId}:${n}`,
      targetId: applicationId,
      payload: { n },
      runAt,
    });
    await trx
      .updateTable('apps.application')
      .set({ next_portal_reminder_at: runAt })
      .where('id', '=', applicationId)
      .execute();
    return created;
  }

  setReminders(applicantId: string, applicationId: string, enabled: boolean): Promise<RemindersResult> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx): Promise<RemindersResult> => {
        const lock = await lockApplicationForPackIn(trx, applicationId);
        if (lock === undefined || lock.applicantId !== applicantId) return { kind: 'NOT_FOUND' };
        const app = await trx
          .updateTable('apps.application')
          .set({
            portal_reminders_enabled: enabled,
            ...(enabled ? {} : { next_portal_reminder_at: null }),
            updated_at: sql`now()`,
          })
          .where('id', '=', applicationId)
          .returning('sends_email_notifications')
          .executeTakeFirstOrThrow();
        if (!enabled) {
          await cancelTimersIn(trx, applicationId, ['PORTAL_CHECK_7D']);
          return { kind: 'UPDATED', enabled, scheduled: false };
        }
        if (lock.status !== 'SUBMITTED' || app.sends_email_notifications)
          return { kind: 'UPDATED', enabled, scheduled: false };
        const pending = await trx
          .selectFrom('apps.due_timer')
          .select('id')
          .where('target_id', '=', applicationId)
          .where('kind', '=', 'PORTAL_CHECK_7D')
          .where('fired_at', 'is', null)
          .where('cancelled_at', 'is', null)
          .executeTakeFirst();
        if (pending !== undefined) return { kind: 'UPDATED', enabled, scheduled: true };
        const history = await trx
          .selectFrom('apps.due_timer')
          .select(({ fn }) => fn.countAll<string>().as('n'))
          .where('target_id', '=', applicationId)
          .where('kind', '=', 'PORTAL_CHECK_7D')
          .executeTakeFirstOrThrow();
        await this.armPortalCheckIn(trx, applicationId, Number(history.n) + 1, this.now());
        return { kind: 'UPDATED', enabled, scheduled: true };
      },
      { lockTimeoutMs: 5000, retry: { maxAttempts: 3, backoffMs: 20 }, label: 'stage6-reminders' },
    );
  }

  /**
   * F-32: the 1-tap mute, authorised by a signed token or a signed button (the caller proved the application, not a session). It mutes at once
   * and for good whatever the status (idempotent), cancelling the pending `PORTAL_CHECK_7D` timers; an `outcome` is then applied through
   * `decide` with `requireUndecided`: a token (a 30-day bearer in a mailbox) records an answer only on an application that has none, so it can
   * neither replace a recorded answer nor re-decide a WAITLISTED one (that stays the signed-in applicant's call). The mute itself still applies.
   */
  async muteReminders(
    applicationId: string,
    outcome: 'ACCEPTED' | 'REJECTED' | undefined,
  ): Promise<'MUTED' | 'NOT_FOUND'> {
    const applicantId = await runTx(
      this.db,
      'DEFAULT',
      async (trx): Promise<string | undefined> => {
        const lock = await lockApplicationForPackIn(trx, applicationId);
        if (lock === undefined) return undefined;
        await trx
          .updateTable('apps.application')
          .set({ portal_reminders_enabled: false, next_portal_reminder_at: null, updated_at: sql`now()` })
          .where('id', '=', applicationId)
          .execute();
        await cancelTimersIn(trx, applicationId, ['PORTAL_CHECK_7D']);
        return lock.applicantId;
      },
      { lockTimeoutMs: 5000, retry: { maxAttempts: 3, backoffMs: 20 }, label: 'stage6-mute' },
    );
    if (applicantId === undefined) return 'NOT_FOUND';
    if (outcome !== undefined) await this.decide(applicantId, applicationId, outcome, true);
    return 'MUTED';
  }

  decide(
    applicantId: string,
    applicationId: string,
    outcome: string,
    requireUndecided = false,
  ): Promise<DecisionResult> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx): Promise<DecisionResult> => {
        // every application of the applicant, ascending: the all-terminal check below reads them under their locks (TC-9 M2)
        const mine = await trx
          .selectFrom('apps.application')
          .select(['id', 'status', 'decision_outcome', 'decided_at'])
          .where('applicant_id', '=', applicantId)
          .orderBy('id')
          .forUpdate()
          .execute();
        const target = mine.find((r) => r.id === applicationId);
        if (target === undefined) return { kind: 'NOT_FOUND' };
        // a WAITLISTED answer is not final: the applicant may still be admitted or refused, so it can be decided again (TC-14 MEDIUM-3)
        const waitlisted = target.status === 'DECISION_RECEIVED' && target.decision_outcome === 'WAITLISTED';
        if (target.status !== 'SUBMITTED' && !waitlisted)
          return { kind: 'WRONG_STATUS', status: target.status };
        if (requireUndecided && target.decision_outcome !== null)
          return { kind: 'WRONG_STATUS', status: target.status };
        const at = this.now();
        await trx
          .updateTable('apps.application')
          .set({
            status: 'DECISION_RECEIVED',
            decision_outcome: outcome,
            decided_at: at,
            updated_at: sql`now()`,
            next_portal_reminder_at: null,
          })
          .where('id', '=', applicationId)
          .execute();
        await cancelTimersIn(trx, applicationId, ['PORTAL_CHECK_7D']);
        // the date the policy implies; the vault's retention sweep is the one that writes it onto the documents (MEDIUM-2)
        const purgeAfter = retentionPurgeAfter(
          mine.map((r) =>
            r.id === applicationId
              ? { status: 'DECISION_RECEIVED', decisionOutcome: outcome, decidedAt: at }
              : { status: r.status, decisionOutcome: r.decision_outcome, decidedAt: r.decided_at },
          ),
        );
        return { kind: 'DECIDED', allTerminal: purgeAfter !== null, purgeAfter };
      },
      { lockTimeoutMs: 5000, retry: { maxAttempts: 3, backoffMs: 20 }, label: 'stage6-decision' },
    );
  }
}
