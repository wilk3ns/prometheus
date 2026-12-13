import type { AllowlistEntry, WikiLayer } from '@prometheus/contracts';
import type { Database } from '@prometheus/db';
import { canonicalJson, type IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import type { Materializer } from '../curator/materializer.js';
import type {
  CrawlRunInsert,
  CrawlTargetWrite,
  InboxRequestRow,
  InboxStore,
  InboxTx,
  OutcomeWrite,
  ReceiptWrite,
  UpsertResult,
} from '../inbox/ports.js';
import type { RequestEvidence } from '../inbox/request-verifier.js';
import { KyselyLayerStore } from './kysely-wiki-layer-repository.js';
import { KyselyWikiRepository } from './kysely-wiki-repository.js';
import type { WikiLayerStore } from './wiki-layer-repository.js';

/**
 * The backoffice inbox over the `wiki_writer` connection. `wiki_writer` holds only SELECT on `apps.wiki_curator_request`, so a handled request is the existence
 * of its row in `wiki.curator_request_outcome`; the advisory lock on the request id serialises replicas and the outcome's primary key is the backstop.
 * Reads of `ops.*` stay inside the column grants of `wiki_writer` (no `SELECT *` there).
 */
const json = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));
const toNumber = (v: string | number | bigint | null): number | null => (v === null ? null : Number(v));

export class KyselyInboxStore implements InboxStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly materializer: Materializer,
  ) {}

  async pendingIds(limit: number): Promise<string[]> {
    const rows = await sql<{ id: string }>`
      SELECT r.id FROM apps.wiki_curator_request r
       WHERE NOT EXISTS (SELECT 1 FROM wiki.curator_request_outcome o WHERE o.request_id = r.id)
       ORDER BY (r.kind = 'QUARANTINE_URGENT') DESC, r.created_at, r.id
       LIMIT ${limit}`.execute(this.db);
    return rows.rows.map((r) => r.id);
  }

  transaction<T>(work: (tx: InboxTx) => Promise<T>): Promise<T> {
    return this.db.transaction().execute((trx) => work(new KyselyInboxTx(trx, this.ids, this.materializer)));
  }
}

class KyselyInboxTx implements InboxTx {
  readonly layers: WikiLayerStore;

  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    readonly materializer: Materializer,
  ) {
    this.layers = new KyselyLayerStore(db, ids);
  }

  async tryLock(requestId: string): Promise<boolean> {
    const r = await sql<{ ok: boolean }>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${`wiki-curator-request:${requestId}`}, 0)) AS ok`.execute(
      this.db,
    );
    return r.rows[0]?.ok === true;
  }

  async hasOutcome(requestId: string): Promise<boolean> {
    const r =
      await sql`SELECT 1 FROM wiki.curator_request_outcome WHERE request_id = ${requestId}::uuid`.execute(
        this.db,
      );
    return r.rows.length > 0;
  }

  async load(requestId: string): Promise<InboxRequestRow | undefined> {
    const r = await sql<{
      id: string;
      kind: InboxRequestRow['kind'];
      source: InboxRequestRow['source'];
      layer: WikiLayer | null;
      node_key: string | null;
      season: string | null;
      expected_version: number | null;
      payload_json: Record<string, unknown>;
      payload_sha256: string;
      reason: string;
      created_at: Date;
      requested_by_admin_id: string | null;
      step_up_challenge_sha256: string | null;
      step_up_assertion_json: unknown;
      credential_id: Buffer | null;
      asserted_sign_count: string | null;
    }>`SELECT id, kind, source, layer, node_key, season, expected_version, payload_json, payload_sha256, reason, created_at,
              requested_by_admin_id, step_up_challenge_sha256, step_up_assertion_json, credential_id, asserted_sign_count
         FROM apps.wiki_curator_request WHERE id = ${requestId}::uuid`.execute(this.db);
    const row = r.rows[0];
    if (row === undefined) return undefined;
    return {
      id: row.id,
      kind: row.kind,
      source: row.source,
      layer: row.layer,
      nodeKey: row.node_key,
      season: row.season,
      expectedVersion: row.expected_version,
      payload: row.payload_json,
      payloadSha256: row.payload_sha256,
      reason: row.reason,
      createdAt: row.created_at,
      requestedByAdminId: row.requested_by_admin_id,
      challengeSha256: row.step_up_challenge_sha256,
      assertionJson: row.step_up_assertion_json,
      credentialId: row.credential_id,
      assertedSignCount: toNumber(row.asserted_sign_count),
    };
  }

  async evidence(row: InboxRequestRow, action: string): Promise<RequestEvidence> {
    const { requestedByAdminId, challengeSha256, credentialId } = row;
    const admin =
      requestedByAdminId === null
        ? undefined
        : (
            await sql<{ status: string; role: string }>`
              SELECT status, role FROM ops.admin_user WHERE id = ${requestedByAdminId}::uuid`.execute(this.db)
          ).rows[0];
    // the LIVE permission table, read in this very transaction: a role the founder removed after the request was queued no longer passes
    const roleMayRunAction =
      admin === undefined
        ? false
        : ((await sql<{ ok: boolean }>`SELECT ops.role_may(${admin.role}, ${action}) AS ok`.execute(this.db))
            .rows[0]?.ok ?? false);
    const challenge =
      challengeSha256 === null
        ? undefined
        : (
            await sql<{
              purpose: string;
              admin_user_id: string | null;
              action_type: string | null;
              payload_sha256: string | null;
              consumed_at: Date | null;
            }>`SELECT purpose, admin_user_id, action_type, payload_sha256, consumed_at
                 FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = ${challengeSha256}`.execute(
              this.db,
            )
          ).rows[0];
    const stored =
      challengeSha256 === null
        ? undefined
        : (
            await sql<{
              purpose: string;
              admin_user_id: string;
              credential_id: Buffer;
              asserted_sign_count: string;
              client_data_json: Buffer;
              authenticator_data: Buffer;
              signature: Buffer;
            }>`SELECT purpose, admin_user_id, credential_id, asserted_sign_count, client_data_json, authenticator_data, signature
                 FROM ops.admin_webauthn_assertion WHERE challenge_sha256 = ${challengeSha256}`.execute(
              this.db,
            )
          ).rows[0];
    const credential =
      credentialId === null
        ? undefined
        : (
            await sql<{
              admin_user_id: string;
              public_key_cose: Buffer;
              revoked_at: Date | null;
              sign_count: string | null;
            }>`SELECT c.admin_user_id, c.public_key_cose, c.revoked_at, k.sign_count
                 FROM ops.admin_credential c
                 LEFT JOIN ops.admin_credential_counter k ON k.credential_id = c.credential_id
                WHERE c.credential_id = ${credentialId}`.execute(this.db)
          ).rows[0];
    return {
      admin: admin === undefined ? undefined : { status: admin.status, role: admin.role },
      roleMayRunAction,
      challenge:
        challenge === undefined
          ? undefined
          : {
              purpose: challenge.purpose,
              adminId: challenge.admin_user_id,
              actionType: challenge.action_type,
              payloadSha256: challenge.payload_sha256,
              consumedAt: challenge.consumed_at,
            },
      storedAssertion:
        stored === undefined
          ? undefined
          : {
              purpose: stored.purpose,
              adminId: stored.admin_user_id,
              credentialId: stored.credential_id,
              assertedSignCount: Number(stored.asserted_sign_count),
              clientDataJson: stored.client_data_json,
              authenticatorData: stored.authenticator_data,
              signature: stored.signature,
            },
      credential:
        credential === undefined || credentialId === null
          ? undefined
          : {
              adminId: credential.admin_user_id,
              credentialIdB64u: Buffer.from(credentialId).toString('base64url'),
              publicKeyCose: credential.public_key_cose,
              revoked: credential.revoked_at !== null,
              storedSignCount: Number(credential.sign_count ?? 0),
            },
    };
  }

  async revisionId(layer: WikiLayer, nodeKey: string, version: number): Promise<string | undefined> {
    const r = await sql<{ id: string }>`
      SELECT id FROM wiki.node_revision
       WHERE layer = ${layer} AND node_key = ${nodeKey} AND version = ${version}
       ORDER BY created_at DESC LIMIT 1`.execute(this.db);
    return r.rows[0]?.id;
  }

  loadAllowlist(): Promise<AllowlistEntry[]> {
    return new KyselyWikiRepository(this.db).loadAllowlist();
  }

  async writeReceipt(r: ReceiptWrite): Promise<string> {
    const id = this.ids.next();
    await sql`
      INSERT INTO wiki.human_edit_receipt
        (id, request_id, admin_user_id, admin_role, action, layer, node_key, season, field_path, before_json, after_json, lock_applied,
         source_url, verbatim_quote, reason, step_up_challenge_sha256, credential_id, asserted_sign_count, payload_sha256, node_revision_id)
      VALUES (${id}::uuid, ${r.requestId}::uuid, ${r.adminId}::uuid, ${r.adminRole}, ${r.action}, ${r.layer ?? null}, ${r.nodeKey ?? null},
              ${r.season ?? null}, ${r.fieldPath ?? null}, ${json(r.before)}::jsonb, ${json(r.after)}::jsonb, ${r.lockApplied ?? false},
              ${r.sourceUrl ?? null}, ${r.verbatimQuote ?? null}, ${r.reason}, ${r.challengeSha256}, ${Buffer.from(r.credentialId)},
              ${r.assertedSignCount}, ${r.payloadSha256}, ${r.nodeRevisionId ?? null}::uuid)`.execute(
      this.db,
    );
    return id;
  }

  async writeOutcome(o: OutcomeWrite): Promise<void> {
    await sql`
      INSERT INTO wiki.curator_request_outcome (request_id, outcome, node_revision_id, receipt_id, detail_code)
      VALUES (${o.requestId}::uuid, ${o.outcome}, ${o.nodeRevisionId}::uuid, ${o.receiptId}::uuid, ${o.detailCode})`.execute(
      this.db,
    );
  }

  async decideSchemaCandidate(args: {
    readonly candidateId: string;
    readonly decision: 'ACCEPTED' | 'REJECTED';
    readonly adminId: string;
    readonly requestId: string;
  }): Promise<'DECIDED' | 'UNKNOWN' | 'SAME_DECISION' | 'NOT_PROPOSED'> {
    const row = (
      await sql<{ status: string }>`
        SELECT status FROM wiki.schema_candidate WHERE id = ${args.candidateId}::uuid FOR UPDATE`.execute(
        this.db,
      )
    ).rows[0];
    if (row === undefined) return 'UNKNOWN';
    if (row.status === args.decision) return 'SAME_DECISION';
    if (row.status !== 'PROPOSED') return 'NOT_PROPOSED';
    await sql`
      UPDATE wiki.schema_candidate
         SET status = ${args.decision}, decided_by_admin_id = ${args.adminId}::uuid, decision_request_id = ${args.requestId}::uuid,
             decided_at = now(), updated_at = now()
       WHERE id = ${args.candidateId}::uuid`.execute(this.db);
    return 'DECIDED';
  }

  async setDisplayNames(args: {
    readonly universityId: string;
    readonly expectedVersion: number;
    readonly names: Readonly<Record<'az' | 'ru' | 'en', string>>;
    readonly reason: string;
  }): Promise<{ readonly version: number; readonly revisionId: string } | 'STALE' | 'UNKNOWN' | 'SAME'> {
    const row = (
      await sql<{ version: number; display_names_json: unknown }>`
        SELECT version, display_names_json FROM wiki.university WHERE id = ${args.universityId} FOR UPDATE`.execute(
        this.db,
      )
    ).rows[0];
    if (row === undefined) return 'UNKNOWN';
    if (row.version !== args.expectedVersion) return 'STALE';
    if (canonicalJson(row.display_names_json) === canonicalJson(args.names)) return 'SAME';
    const version = row.version + 1;
    await sql`
      UPDATE wiki.university SET display_names_json = ${JSON.stringify(args.names)}::jsonb, version = ${version}
       WHERE id = ${args.universityId}`.execute(this.db);
    const revisionId = this.ids.next();
    await sql`
      INSERT INTO wiki.node_revision (id, layer, node_key, version, actor, before_json, after_json, reason)
      VALUES (${revisionId}::uuid, 'UNIVERSITY', ${args.universityId}, ${version}, 'HUMAN',
              ${JSON.stringify({ display_names: row.display_names_json })}::jsonb, ${JSON.stringify({ display_names: args.names })}::jsonb, ${args.reason})`.execute(
      this.db,
    );
    return { version, revisionId };
  }

  async upsertAllowlist(e: AllowlistEntry): Promise<UpsertResult> {
    const existing = (
      await sql<{
        country_iso2: string;
        org_kind: string;
        allow_subdomains: boolean;
        default_fetch_mode: string;
        active: boolean;
        notes: string | null;
      }>`SELECT country_iso2, org_kind, allow_subdomains, default_fetch_mode, active, notes
           FROM wiki.official_domain_allowlist WHERE host = ${e.host} FOR UPDATE`.execute(this.db)
    ).rows[0];
    const notes = e.notes ?? null;
    const active = e.active ?? true;
    if (
      existing !== undefined &&
      existing.country_iso2.trim() === e.country_iso2 &&
      existing.org_kind === e.org_kind &&
      existing.allow_subdomains === e.allow_subdomains &&
      existing.default_fetch_mode === e.default_fetch_mode &&
      existing.active === active &&
      existing.notes === notes
    )
      return 'UNCHANGED';
    await sql`
      INSERT INTO wiki.official_domain_allowlist (host, country_iso2, org_kind, allow_subdomains, default_fetch_mode, notes, active)
      VALUES (${e.host}, ${e.country_iso2}, ${e.org_kind}, ${e.allow_subdomains}, ${e.default_fetch_mode}, ${notes}, ${active})
      ON CONFLICT (host) DO UPDATE
        SET country_iso2 = EXCLUDED.country_iso2, org_kind = EXCLUDED.org_kind, allow_subdomains = EXCLUDED.allow_subdomains,
            default_fetch_mode = EXCLUDED.default_fetch_mode, notes = EXCLUDED.notes, active = EXCLUDED.active, updated_at = now()`.execute(
      this.db,
    );
    return existing === undefined ? 'CREATED' : 'CHANGED';
  }

  async upsertCrawlTarget(t: CrawlTargetWrite): Promise<UpsertResult> {
    const existing = (
      await sql<{
        country_iso2: string;
        layer_hint: string;
        seed_urls_json: unknown;
        max_depth: number;
        max_pages: number;
        active: boolean;
        bound_layer: string | null;
        bound_node_key: string | null;
        season: string | null;
      }>`SELECT country_iso2, layer_hint, seed_urls_json, max_depth, max_pages, active, bound_layer, bound_node_key, season
           FROM wiki.crawl_target WHERE target_key = ${t.targetKey} FOR UPDATE`.execute(this.db)
    ).rows[0];
    if (
      existing !== undefined &&
      existing.country_iso2.trim() === t.countryIso2 &&
      existing.layer_hint === t.layerHint &&
      canonicalJson(existing.seed_urls_json) === canonicalJson(t.seedUrls) &&
      existing.max_depth === t.maxDepth &&
      existing.max_pages === t.maxPages &&
      existing.active === t.active &&
      existing.bound_layer === t.boundLayer &&
      existing.bound_node_key === t.boundNodeKey &&
      existing.season === t.season
    )
      return 'UNCHANGED';
    await sql`
      INSERT INTO wiki.crawl_target
        (id, target_key, country_iso2, layer_hint, seed_urls_json, max_depth, max_pages, active, bound_layer, bound_node_key, season)
      VALUES (${this.ids.next()}::uuid, ${t.targetKey}, ${t.countryIso2}, ${t.layerHint}, ${JSON.stringify(t.seedUrls)}::jsonb, ${t.maxDepth},
              ${t.maxPages}, ${t.active}, ${t.boundLayer}, ${t.boundNodeKey}, ${t.season})
      ON CONFLICT (target_key) DO UPDATE
        SET country_iso2 = EXCLUDED.country_iso2, layer_hint = EXCLUDED.layer_hint, seed_urls_json = EXCLUDED.seed_urls_json,
            max_depth = EXCLUDED.max_depth, max_pages = EXCLUDED.max_pages, active = EXCLUDED.active, bound_layer = EXCLUDED.bound_layer,
            bound_node_key = EXCLUDED.bound_node_key, season = EXCLUDED.season, updated_at = now()`.execute(
      this.db,
    );
    return existing === undefined ? 'CREATED' : 'CHANGED';
  }

  async findActiveCrawlTarget(targetKey: string): Promise<{ readonly countryIso2: string } | undefined> {
    const r = await sql<{ country_iso2: string }>`
      SELECT country_iso2 FROM wiki.crawl_target WHERE target_key = ${targetKey} AND active`.execute(this.db);
    const row = r.rows[0];
    return row === undefined ? undefined : { countryIso2: row.country_iso2.trim() };
  }

  async findBoundCrawlTarget(
    layer: WikiLayer,
    nodeKey: string,
  ): Promise<{ readonly targetKey: string; readonly countryIso2: string } | undefined> {
    const r = await sql<{ target_key: string; country_iso2: string }>`
      SELECT target_key, country_iso2 FROM wiki.crawl_target
       WHERE active AND bound_layer = ${layer} AND bound_node_key = ${nodeKey}
       ORDER BY target_key LIMIT 1`.execute(this.db);
    const row = r.rows[0];
    return row === undefined
      ? undefined
      : { targetKey: row.target_key, countryIso2: row.country_iso2.trim() };
  }

  async activeRun(args: {
    readonly runKind: 'CRAWL_TARGET' | 'SEASONAL_BUILD';
    readonly targetKey: string | null;
  }): Promise<{ readonly mode: string } | undefined> {
    const r = await sql<{ mode: string }>`
      SELECT mode FROM wiki.crawl_run
       WHERE run_kind = ${args.runKind} AND target_key IS NOT DISTINCT FROM ${args.targetKey} AND status IN ('QUEUED', 'RUNNING') LIMIT 1`.execute(
      this.db,
    );
    return r.rows[0];
  }

  async lastStartedRun(targetKey: string): Promise<Date | undefined> {
    const r = await sql<{ at: Date | null }>`
      SELECT max(started_at) AS at FROM wiki.crawl_run WHERE target_key = ${targetKey} AND started_at IS NOT NULL`.execute(
      this.db,
    );
    return r.rows[0]?.at ?? undefined;
  }

  async manualTriggersSince(since: Date): Promise<number> {
    const r = await sql<{ n: string }>`
      SELECT count(*) AS n FROM wiki.crawl_run
       WHERE run_kind = 'CRAWL_TARGET' AND requested_by_admin_id IS NOT NULL AND created_at >= ${since}`.execute(
      this.db,
    );
    return Number(r.rows[0]?.n ?? 0);
  }

  async insertCrawlRun(run: CrawlRunInsert): Promise<boolean> {
    const r = await sql`
      INSERT INTO wiki.crawl_run (id, request_id, run_kind, mode, target_key, country_iso2, season, status, requested_by_admin_id)
      VALUES (${this.ids.next()}::uuid, ${run.requestId}::uuid, ${run.runKind}, ${run.mode}, ${run.targetKey}, ${run.countryIso2}, ${run.season},
              'QUEUED', ${run.adminId}::uuid)
      ON CONFLICT DO NOTHING
      RETURNING id`.execute(this.db);
    return r.rows.length > 0;
  }
}
