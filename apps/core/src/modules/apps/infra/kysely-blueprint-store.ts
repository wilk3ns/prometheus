import { runTx, type Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import { toUuid, type Uuid } from '../../../durable/durable-types.js';
import {
  parseApplicationStatus,
  type ApplicationFacts,
  type BlueprintHead,
  type ApplyOutcome,
  type BlueprintStorePort,
  type ConsolidatedCancel,
  type OpsReviewMove,
  type OrderSiblingState,
} from '../app/blueprint-ports.js';
import type { ResolvingRow, ResolvingWindow, StaleResolvingStore } from '../app/blueprint-sweep.js';
import {
  checklistFor,
  type BlueprintArtifact,
  type BlueprintPayload,
  type ChecklistDraft,
} from '../domain/blueprint.js';
import {
  documentSatisfies,
  DocumentConstraints,
  isSatisfiable,
  strictestOf,
  type DocumentConstraints as Constraints,
  type StoredDocumentFacts,
} from '../domain/constraints.js';
import { countOpenMandatoryIn } from './checklist-store.js';
import { applyTranslationWaiverIn } from './translation-waiver.js';
import { scheduleTimerIn, scheduleTimersIn } from './kysely-apps-store.js';
import type { MatchedProfileSnapshot } from '../domain/profile-snapshot.js';

type Trx = Transaction<DB>;

const READY_STATUSES = ['COLLECTING_DOCS', 'READY_TO_SUBMIT'] as const;
/** Applications that still count when a slot group's strictest constraints are folded (a closed application relaxes it). */
const ACTIVE_STATUSES = [
  'PAID_RESOLVING_REQ',
  'OPS_REVIEW_REQ',
  'COLLECTING_DOCS',
  'READY_TO_SUBMIT',
  'SUBMITTED',
];
const DAY_MS = 86_400_000;

/**
 * `BlueprintStorePort` over `app_core`: everything WF-02 persists in `apps.*`. Each state change is a compare-and-set on
 * `apps.application.status` taken under the row lock (L4 first, then the applicant's slot groups in ascending
 * `requirement_code`), so a sibling WF-02, a swap that closed the application, or a replay can never move it twice. None
 * of it touches commerce tables, so none of it takes L0 / L1 / L2 (TECH_CONSULT-9 M2).
 */
export class KyselyBlueprintStore implements BlueprintStorePort, StaleResolvingStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly now: () => Date,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async loadHead(applicationId: Uuid): Promise<BlueprintHead | null> {
    const r = await this.db
      .selectFrom('apps.application as a')
      .select([
        'a.id',
        'a.order_id',
        'a.order_item_id',
        'a.status',
        'a.priced_profile_version',
        sql<boolean>`a.matched_profile_snapshot_json IS NOT NULL AND jsonb_typeof(a.matched_profile_snapshot_json) = 'object'`.as(
          'has_snapshot',
        ),
        sql<number | null>`(a.matched_profile_snapshot_json ->> 'profile_version')::int`.as(
          'profile_version',
        ),
      ])
      .where('a.id', '=', applicationId)
      .executeTakeFirst();
    if (r === undefined) return null;
    return {
      applicationId: toUuid(r.id),
      orderId: toUuid(r.order_id),
      orderItemId: toUuid(r.order_item_id),
      status: parseApplicationStatus(r.status),
      hasSnapshot: r.has_snapshot,
      profileVersion: r.profile_version,
      pricedProfileVersion: r.priced_profile_version,
    };
  }

  async loadFacts(applicationId: Uuid): Promise<ApplicationFacts | null> {
    const r = await this.db
      .selectFrom('apps.application as a')
      .select([
        'a.id',
        'a.applicant_id',
        'a.order_id',
        'a.order_item_id',
        'a.status',
        'a.program_id',
        'a.program_season_spec_id',
        'a.admission_season',
        'a.matched_profile_snapshot_json',
        'a.priced_profile_version',
        'a.priced_at',
        'a.created_at',
      ])
      .where('a.id', '=', applicationId)
      .executeTakeFirst();
    if (r === undefined) return null;
    const snap = r.matched_profile_snapshot_json;
    return {
      id: toUuid(r.id),
      applicantId: r.applicant_id,
      orderId: toUuid(r.order_id),
      orderItemId: toUuid(r.order_item_id),
      status: parseApplicationStatus(r.status),
      programId: r.program_id,
      specId: r.program_season_spec_id,
      admissionSeason: r.admission_season,
      snapshot:
        typeof snap === 'object' && snap !== null && !Array.isArray(snap)
          ? (snap as unknown as MatchedProfileSnapshot)
          : null,
      pricedProfileVersion: r.priced_profile_version,
      pricedAt: r.priced_at,
      createdAt: r.created_at,
    };
  }

  async statusOf(applicationId: string): Promise<string | null> {
    const r = await this.db
      .selectFrom('apps.application')
      .select('status')
      .where('id', '=', applicationId)
      .executeTakeFirst();
    return r?.status ?? null;
  }

  async attemptOf(applicationId: string): Promise<number | null> {
    const r = await this.db
      .selectFrom('apps.application')
      .select('blueprint_attempt')
      .where('id', '=', applicationId)
      .executeTakeFirst();
    return r?.blueprint_attempt ?? null;
  }

  /** Keyset by `id` (UUIDv7: creation order): an exact, microsecond-safe cursor, unlike a `created_at` timestamp rounded to ms in JS. */
  async resolvingWindow(
    window: ResolvingWindow,
    after: string | null,
    limit: number,
  ): Promise<readonly ResolvingRow[]> {
    // an Ops re-resolve (T7) restarts the clock: the run it asked for is dated from the request, not from the payment
    const since = sql<Date>`coalesce(resolve_requested_at, created_at)`;
    let q = this.db
      .selectFrom('apps.application')
      .select(['id', 'order_id'])
      .where('status', '=', 'PAID_RESOLVING_REQ')
      .where(since, '<', window.to);
    if (window.from !== null) q = q.where(since, '>=', window.from);
    if (after !== null) q = q.where('id', '>', after);
    const rows = await q.orderBy('id').limit(limit).execute();
    return rows.map((r) => ({ id: r.id, orderId: r.order_id }));
  }

  /** WF-21: inbox rows older than 7 days are dead (the curator only reads the last 24 h; a stalled WF-02 has left by 30 min). */
  async pruneVerifyRequests(olderThan: Date): Promise<number> {
    const r = await this.db
      .deleteFrom('apps.wiki_verify_request')
      .where('requested_at', '<', olderThan)
      .executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  async findBlueprint(
    compositeKey: string,
    versionsHash: string,
    compilerVersion: number,
  ): Promise<{ id: Uuid; payload: BlueprintPayload } | null> {
    const r = await this.db
      .selectFrom('apps.compiled_blueprint')
      .select(['id', 'payload_json'])
      .where('composite_key', '=', compositeKey)
      .where('wiki_versions_hash', '=', versionsHash)
      .where('compiler_version', '=', compilerVersion)
      .executeTakeFirst();
    return r === undefined
      ? null
      : { id: toUuid(r.id), payload: r.payload_json as unknown as BlueprintPayload };
  }

  async persistBlueprint(artifact: BlueprintArtifact, specId: string, originRuleId: string): Promise<Uuid> {
    await this.db
      .insertInto('apps.compiled_blueprint')
      .values({
        id: this.ids.next(),
        composite_key: artifact.compositeKey,
        program_season_spec_id: specId,
        origin_equivalency_rule_id: originRuleId,
        wiki_versions_json: JSON.stringify(artifact.versionsJson),
        wiki_versions_hash: artifact.versionsHash,
        compiler_version: artifact.compilerVersion,
        payload_json: JSON.stringify(artifact.payload),
      })
      .onConflict((oc) => oc.columns(['composite_key', 'wiki_versions_hash', 'compiler_version']).doNothing())
      .execute();
    const row = await this.db
      .selectFrom('apps.compiled_blueprint')
      .select('id')
      .where('composite_key', '=', artifact.compositeKey)
      .where('wiki_versions_hash', '=', artifact.versionsHash)
      .where('compiler_version', '=', artifact.compilerVersion)
      .executeTakeFirstOrThrow();
    return toUuid(row.id);
  }

  async linkBlueprint(applicationId: Uuid, blueprintId: Uuid): Promise<void> {
    await this.db
      .updateTable('apps.application')
      .set({ compiled_blueprint_id: blueprintId, updated_at: sql`now()` })
      .where('id', '=', applicationId)
      .where('status', 'in', ['PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ'])
      .execute();
  }

  async recordIneligibleReasons(applicationId: Uuid, reasons: readonly string[]): Promise<void> {
    await this.db
      .updateTable('apps.application')
      .set({ eligibility_reasons_json: JSON.stringify(reasons) })
      .where('id', '=', applicationId)
      .where('status', 'in', ['PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ'])
      .execute();
  }

  async markOpsReview(applicationId: Uuid): Promise<OpsReviewMove> {
    const moved = await this.db
      .updateTable('apps.application')
      .set({ status: 'OPS_REVIEW_REQ', updated_at: sql`now()` })
      .where('id', '=', applicationId)
      .where('status', '=', 'PAID_RESOLVING_REQ')
      .returning('id')
      .executeTakeFirst();
    if (moved !== undefined) return { moved: true, status: 'OPS_REVIEW_REQ' };
    const now = await this.db
      .selectFrom('apps.application')
      .select('status')
      .where('id', '=', applicationId)
      .executeTakeFirst();
    return { moved: false, status: now === undefined ? 'MISSING' : parseApplicationStatus(now.status) };
  }

  async scheduleColdEscalation(applicationId: Uuid, runAt: Date): Promise<void> {
    await scheduleTimerIn(this.db, this.ids, {
      kind: 'BLUEPRINT_COLD_ESCALATE',
      dedupeKey: `cold-stall:${applicationId}`,
      targetId: applicationId,
      runAt,
    });
  }

  async scheduleConsolidatedNotice(orderId: Uuid, runAt: Date): Promise<void> {
    await scheduleTimerIn(this.db, this.ids, {
      kind: 'BLUEPRINT_CONSOLIDATE_3M',
      dedupeKey: `blueprint-consolidate:${orderId}`,
      targetId: orderId,
      runAt,
    });
  }

  /**
   * One compare-and-set (TECH_CONSULT-12 MEDIUM-1): only a timer NO handler has claimed or fired can be withdrawn. The handler's
   * claim (`claimed_at`) precedes its send, so "cancel won" proves the handler never ran for this order. A handler whose dispatch
   * FAILED released its claim (`recordFailure` clears `claimed_at`) but left `_attempts` in the payload (TECH_CONSULT-13 MEDIUM-B):
   * it may already have started the notice workflow with the applications it saw, so such a timer is as lost as a claimed one.
   */
  async cancelConsolidatedNotice(orderId: Uuid): Promise<ConsolidatedCancel> {
    const key = `blueprint-consolidate:${orderId}`;
    const won = await this.db
      .updateTable('apps.due_timer')
      .set({ cancelled_at: sql`now()` })
      .where('dedupe_key', '=', key)
      .where('fired_at', 'is', null)
      .where('cancelled_at', 'is', null)
      .where('claimed_at', 'is', null)
      .where(sql<boolean>`payload_json -> '_attempts' IS NULL`)
      .returning('id')
      .executeTakeFirst();
    if (won !== undefined) return 'CANCELLED';
    const row = await this.db
      .selectFrom('apps.due_timer')
      .select([
        'claimed_at',
        'fired_at',
        'cancelled_at',
        sql<boolean>`payload_json -> '_attempts' IS NOT NULL`.as('attempted'),
      ])
      .where('dedupe_key', '=', key)
      .executeTakeFirst();
    if (row === undefined) return 'NO_TIMER';
    // cancelled earlier by this order's last sibling (a replay or a racing sibling): that one owns the consolidated notice
    return row.cancelled_at !== null && row.claimed_at === null && row.fired_at === null && !row.attempted
      ? 'CANCELLED'
      : 'LOST';
  }

  async siblings(orderId: Uuid): Promise<OrderSiblingState> {
    const [apps, timer] = await Promise.all([
      this.db
        .selectFrom('apps.application')
        .select(['id', 'status'])
        .where('order_id', '=', orderId)
        .orderBy('id')
        .execute(),
      this.db
        .selectFrom('apps.due_timer')
        .select([
          'claimed_at',
          'fired_at',
          sql<boolean>`payload_json -> '_attempts' IS NOT NULL`.as('attempted'),
        ])
        .where('dedupe_key', '=', `blueprint-consolidate:${orderId}`)
        .executeTakeFirst(),
    ]);
    return {
      total: apps.length,
      settled: apps.filter((a) => a.status !== 'PAID_RESOLVING_REQ').length,
      ready: apps
        .filter((a) => (READY_STATUSES as readonly string[]).includes(a.status))
        .map((a) => toUuid(a.id)),
      consolidatedTimerFired:
        timer?.fired_at != null || timer?.claimed_at != null || timer?.attempted === true,
    };
  }

  async applyEligible(args: {
    readonly applicationId: Uuid;
    readonly blueprintId: Uuid;
    readonly verdict: 'ELIGIBLE' | 'ELIGIBLE_WITH_CONDITIONS';
    readonly conditions: readonly string[];
  }): Promise<ApplyOutcome> {
    return runTx(this.db, 'DEFAULT', (trx) => this.applyIn(trx, args), {
      lockTimeoutMs: 5000,
      retry: { maxAttempts: 3, backoffMs: 20 },
      label: 'blueprint-apply',
    });
  }

  private async applyIn(
    trx: Trx,
    args: {
      readonly applicationId: Uuid;
      readonly blueprintId: Uuid;
      readonly verdict: 'ELIGIBLE' | 'ELIGIBLE_WITH_CONDITIONS';
      readonly conditions: readonly string[];
    },
  ): Promise<ApplyOutcome> {
    // L4: the application row first; the status CAS is taken under the lock
    const app = await trx
      .selectFrom('apps.application')
      .select(['id', 'applicant_id', 'status', 'matched_profile_snapshot_json'])
      .where('id', '=', args.applicationId)
      .forUpdate()
      .executeTakeFirst();
    if (app === undefined || app.status !== 'PAID_RESOLVING_REQ')
      return {
        kind: 'NOT_RESOLVING',
        status: app === undefined ? 'MISSING' : parseApplicationStatus(app.status),
      };
    const blueprint = await trx
      .selectFrom('apps.compiled_blueprint')
      .select('payload_json')
      .where('id', '=', args.blueprintId)
      .executeTakeFirstOrThrow();
    const payload = blueprint.payload_json as unknown as BlueprintPayload;
    const snapshot = app.matched_profile_snapshot_json as unknown as MatchedProfileSnapshot | null;
    const draft = checklistFor(payload, snapshot?.is_minor === true);
    const asOf = this.now();
    const deadline = new Date(payload.layers.program.app_window_close_at);

    // slot groups in ascending requirement_code: the same order in every sibling WF-02, so none can deadlock
    for (const item of draft) await this.mergeItem(trx, app.applicant_id, app.id, item, deadline);
    await this.relinkDocuments(trx, app.applicant_id, app.id, draft, asOf);
    // the waiver reads the blueprint through the application row: bind it first (the update below states the rest)
    await trx
      .updateTable('apps.application')
      .set({ compiled_blueprint_id: args.blueprintId })
      .where('id', '=', app.id)
      .execute();
    await applyTranslationWaiverIn(trx, [app.id]);

    const open = await countOpenMandatoryIn(trx, app.id);
    const status = open === 0 ? 'READY_TO_SUBMIT' : 'COLLECTING_DOCS';
    await trx
      .updateTable('apps.application')
      .set({
        status,
        eligibility_verdict: args.verdict,
        eligibility_reasons_json: JSON.stringify(args.conditions),
        portal_url: payload.portal.portal_url,
        sends_email_notifications: payload.portal.sends_email_notifications,
        official_deadline_at: deadline,
        updated_at: sql`now()`,
      })
      .where('id', '=', app.id)
      .execute();
    await scheduleTimersIn(
      trx,
      this.ids,
      (
        [
          ['14d', 'DEADLINE_14D', 14 * DAY_MS],
          ['72h', 'DEADLINE_72H', 3 * DAY_MS],
          ['due', 'APP_DEADLINE', 0],
        ] as const
      ).map(([suffix, kind, offsetMs]) => ({
        kind,
        dedupeKey: `deadline:${app.id}:${suffix}`,
        targetId: app.id,
        runAt: new Date(deadline.getTime() - offsetMs),
      })),
    );
    return { kind: 'APPLIED', status };
  }

  /** Slot group + checklist item of one requirement; the group's strictest constraints fold every ACTIVE application. */
  private async mergeItem(
    trx: Trx,
    applicantId: string,
    applicationId: string,
    item: ChecklistDraft,
    deadline: Date,
  ): Promise<void> {
    // one statement: creates the group or takes the row lock of the existing one (ON CONFLICT DO UPDATE), either way returns it
    const group = await trx
      .insertInto('apps.slot_group')
      .values({ id: this.ids.next(), applicant_id: applicantId, requirement_code: item.requirement_code })
      .onConflict((oc) =>
        oc.columns(['applicant_id', 'requirement_code']).doUpdateSet({ updated_at: sql`now()` }),
      )
      .returning(['id', 'strictest_constraints_json'])
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('apps.checklist_item')
      .values({
        id: this.ids.next(),
        application_id: applicationId,
        slot_group_id: group.id,
        requirement_code: item.requirement_code,
        is_mandatory: item.is_mandatory,
        phase: item.phase,
        constraints_json: JSON.stringify(item.constraints),
        due_at: deadline,
      })
      .onConflict((oc) => oc.columns(['application_id', 'requirement_code']).doNothing())
      .execute();
    const all = await trx
      .selectFrom('apps.checklist_item as c')
      .innerJoin('apps.application as a', 'a.id', 'c.application_id')
      .select('c.constraints_json')
      .where('c.slot_group_id', '=', group.id)
      .where('a.status', 'in', [...ACTIVE_STATUSES])
      .execute();
    const merged = strictestOf(all.map((r) => parseConstraints(r.constraints_json)));
    if (!isSatisfiable(merged))
      this.log({ event: 'SLOT_GROUP_UNSATISFIABLE', severity: 'P2', slotGroupId: group.id });
    if (
      JSON.stringify(sortedKeys(merged)) !==
      JSON.stringify(sortedKeys(parseConstraints(group.strictest_constraints_json)))
    )
      await trx
        .updateTable('apps.slot_group')
        .set({ strictest_constraints_json: JSON.stringify(merged), updated_at: sql`now()` })
        .where('id', '=', group.id)
        .execute();
  }

  /**
   * Auto-link: a VALIDATED document of the slot group satisfies the (possibly tightened) strictest constraints -> the
   * item is VALIDATED and linked; a validated document the new limits no longer fit -> NEEDS_REVISION (on every item of
   * the group, so a sibling application is downgraded too, never silently left "validated" against looser limits).
   */
  private async relinkDocuments(
    trx: Trx,
    applicantId: string,
    applicationId: string,
    draft: readonly ChecklistDraft[],
    asOf: Date,
  ): Promise<void> {
    // the common case (a first application, nothing uploaded yet): one read, no per-group document scan
    const anyValidated = await trx
      .selectFrom('vault.document')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .where('validation_status', '=', 'VALIDATED')
      .where('clean_blob', 'is not', null)
      .limit(1)
      .executeTakeFirst();
    if (anyValidated === undefined) return;
    for (const item of draft) {
      const group = await trx
        .selectFrom('apps.slot_group')
        .select(['id', 'strictest_constraints_json'])
        .where('applicant_id', '=', applicantId)
        .where('requirement_code', '=', item.requirement_code)
        .executeTakeFirstOrThrow();
      const strictest = parseConstraints(group.strictest_constraints_json);
      // the vault says what its documents are: a validated document with a clean blob, its size, mime, expiry and page count (architect M-C1 C1 F-E)
      const docs = await trx
        .selectFrom('vault.document_checklist_facts_v')
        .select(['document_id', 'size_bytes', 'mime', 'pages', 'expires_on'])
        .where('slot_group_id', '=', group.id)
        .orderBy('created_at', 'desc')
        .execute();
      const facts = new Map(docs.map((d) => [d.document_id ?? '', documentFacts(d)]));
      const best = docs.find((d) =>
        documentSatisfies(facts.get(d.document_id ?? '') as StoredDocumentFacts, strictest, asOf.getTime()),
      );
      const items = await trx
        .selectFrom('apps.checklist_item')
        .select(['id', 'application_id', 'status', 'linked_document_id'])
        .where('slot_group_id', '=', group.id)
        .where('status', '<>', 'WAIVED')
        .orderBy('id')
        .forUpdate()
        .execute();
      for (const it of items) {
        const linked = it.linked_document_id === null ? undefined : facts.get(it.linked_document_id);
        if (linked !== undefined && it.status === 'VALIDATED') {
          // already validated: only a tightening that the document no longer meets moves it back
          if (!documentSatisfies(linked, strictest, asOf.getTime()))
            await this.setItem(trx, it.id, 'NEEDS_REVISION', it.linked_document_id);
          continue;
        }
        if (
          it.status !== 'MISSING' ||
          (it.application_id !== applicationId && it.linked_document_id !== null)
        )
          continue;
        if (best?.document_id != null) await this.setItem(trx, it.id, 'VALIDATED', best.document_id);
        else if (docs[0]?.document_id != null)
          await this.setItem(trx, it.id, 'NEEDS_REVISION', docs[0].document_id);
      }
    }
  }

  private async setItem(trx: Trx, itemId: string, status: string, documentId: string | null): Promise<void> {
    await trx
      .updateTable('apps.checklist_item')
      .set({ status, linked_document_id: documentId, updated_at: sql`now()` })
      .where('id', '=', itemId)
      .execute();
  }
}

function sortedKeys(c: Constraints): Array<[string, unknown]> {
  return Object.entries(c).sort(([a], [b]) => a.localeCompare(b));
}

function parseConstraints(raw: unknown): Constraints {
  const parsed = DocumentConstraints.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

/** `pages` is the view's NUMERIC (a string over the wire): `Number()`, and only when the report really carried a number. */
function documentFacts(d: {
  size_bytes: string | number | bigint | null;
  mime: string | null;
  pages: string | number | null;
  expires_on: string | Date | null;
}): StoredDocumentFacts {
  return {
    sizeBytes: Number(d.size_bytes),
    mime: d.mime ?? '',
    pages: d.pages === null ? undefined : Number(d.pages),
    expiresOn:
      d.expires_on === null
        ? undefined
        : typeof d.expires_on === 'string'
          ? d.expires_on
          : d.expires_on.toISOString().slice(0, 10),
  };
}
