import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import type {
  PortalHealthReadPort,
  PortalHealthRow,
  QuarantineRow,
  SchemaProposalRow,
  WikiNodeDetail,
  WikiNodeListQuery,
  WikiNodeListRow,
  WikiNodeRevisionRow,
  WikiStudioReadPort,
} from '../app/studio-ports.js';

/**
 * The Wiki Studio lists (M4) and the portal health board (M5) on the `ops_api_server` pool: `ops_api` holds SELECT on `wiki.node_revision`, `wiki.schema_candidate`
 * and `wiki.university` since 0021, `app_core` on `apps.application` and `ops.discrepancy_ticket`. Reads only; no student column is named anywhere in this file.
 */
/** `%`, `_` and `\` are LIKE metacharacters: a search for `a_b` finds `a_b`, never `axb`. */
const likeEscape = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

const HISTORY_LIMIT = 20;

export class KyselyStudioReader implements WikiStudioReadPort, PortalHealthReadPort {
  async nodes(tx: TxScope, query: WikiNodeListQuery): Promise<readonly WikiNodeListRow[]> {
    const pattern = query.q === undefined ? null : `%${likeEscape(query.q.toLowerCase())}%`;
    const r = await sql<{
      layer: string;
      node_key: string;
      version: number;
      actor: string;
      depth: string | null;
      created_at: Date;
    }>`
      SELECT layer, node_key, version, actor, after_json ->> 'verification_depth' AS depth, created_at FROM (
        SELECT DISTINCT ON (layer, node_key) layer, node_key, version, actor, after_json, created_at
          FROM wiki.node_revision
         WHERE (${query.layer ?? null}::text IS NULL OR layer = ${query.layer ?? null})
           AND (${pattern}::text IS NULL OR lower(node_key) LIKE ${pattern} ESCAPE '\\')
         ORDER BY layer, node_key, version DESC, created_at DESC
      ) latest
       WHERE (${query.after?.layer ?? null}::text IS NULL OR (layer, node_key) > (${query.after?.layer ?? null}, ${query.after?.nodeKey ?? null}))
       ORDER BY layer, node_key
       LIMIT ${query.fetch}`.execute(toKysely(tx));
    return r.rows.map((x) => ({
      layer: x.layer,
      nodeKey: x.node_key,
      version: x.version,
      actor: x.actor,
      verificationDepth: x.depth,
      updatedAt: x.created_at.toISOString(),
    }));
  }

  async node(tx: TxScope, layer: string, nodeKey: string): Promise<WikiNodeDetail | undefined> {
    const db = toKysely(tx);
    const revisions = await sql<{
      version: number;
      actor: string;
      reason: string;
      quarantine_reason_code: string | null;
      before_json: unknown;
      after_json: unknown;
      created_at: Date;
    }>`
      SELECT version, actor, reason, quarantine_reason_code, before_json, after_json, created_at
        FROM wiki.node_revision
       WHERE layer = ${layer} AND node_key = ${nodeKey}
       ORDER BY version DESC, created_at DESC
       LIMIT ${HISTORY_LIMIT}`.execute(db);
    const latest = revisions.rows[0];
    if (latest === undefined) return undefined;
    const quarantined =
      latest.quarantine_reason_code !== null &&
      (latest.after_json as { verification_depth?: unknown } | null)?.verification_depth === 'QUARANTINED';
    const locks = await sql<{ field_path: string }>`
      SELECT DISTINCT field_path FROM wiki.human_edit_receipt
       WHERE layer = ${layer} AND node_key = ${nodeKey} AND action = 'FIELD_EDIT' AND lock_applied AND field_path IS NOT NULL
       ORDER BY field_path`.execute(db);
    const history: WikiNodeRevisionRow[] = revisions.rows.map((x) => ({
      version: x.version,
      actor: x.actor,
      reason: x.reason,
      quarantineReasonCode: x.quarantine_reason_code,
      createdAt: x.created_at.toISOString(),
    }));
    return {
      layer,
      nodeKey,
      version: latest.version,
      actor: latest.actor,
      quarantineReasonCode: latest.quarantine_reason_code,
      fields: quarantined ? latest.before_json : latest.after_json,
      quarantineEvidence: quarantined
        ? ((latest.after_json as { evidence?: unknown } | null)?.evidence ?? null)
        : null,
      lockedFieldPaths: locks.rows.map((x) => x.field_path),
      history,
      updatedAt: latest.created_at.toISOString(),
    };
  }

  async quarantines(tx: TxScope, limit: number): Promise<readonly QuarantineRow[]> {
    // the LATEST revision of each node (by version, then time); the nodes whose latest revision is a quarantine are the quarantined ones: an unquarantine writes a newer revision
    const r = await sql<{
      layer: string;
      node_key: string;
      version: number;
      reason_code: string;
      actor: string;
      created_at: Date;
    }>`
      SELECT layer, node_key, version, quarantine_reason_code AS reason_code, actor, created_at FROM (
        SELECT DISTINCT ON (layer, node_key) layer, node_key, version, quarantine_reason_code, actor, created_at, after_json
          FROM wiki.node_revision
         ORDER BY layer, node_key, version DESC, created_at DESC
      ) latest
       WHERE quarantine_reason_code IS NOT NULL AND after_json ->> 'verification_depth' = 'QUARANTINED'
       ORDER BY created_at DESC, layer, node_key
       LIMIT ${limit}`.execute(toKysely(tx));
    return r.rows.map((x) => ({
      layer: x.layer,
      nodeKey: x.node_key,
      version: x.version,
      reasonCode: x.reason_code,
      actor: x.actor,
      quarantinedAt: x.created_at.toISOString(),
    }));
  }

  async schemaProposals(tx: TxScope, limit: number): Promise<readonly SchemaProposalRow[]> {
    const r = await sql<{
      id: string;
      layer: string;
      field_path: string;
      proposed_type: string;
      proposed_enum_json: unknown;
      occurrences: number;
      evidence_count: number;
      status: string;
      decided_at: Date | null;
      created_at: Date;
    }>`
      SELECT id, layer, field_path, proposed_type, proposed_enum_json, occurrences, jsonb_array_length(evidence_json)::int AS evidence_count,
             status, decided_at, created_at
        FROM wiki.schema_candidate
       ORDER BY (status = 'PROPOSED') DESC, created_at DESC, id
       LIMIT ${limit}`.execute(toKysely(tx));
    return r.rows.map((x) => ({
      id: x.id,
      layer: x.layer,
      fieldPath: x.field_path,
      proposedType: x.proposed_type,
      proposedEnum:
        Array.isArray(x.proposed_enum_json) && x.proposed_enum_json.every((v) => typeof v === 'string')
          ? x.proposed_enum_json
          : null,
      occurrences: x.occurrences,
      evidenceCount: x.evidence_count,
      status: x.status,
      decidedAt: x.decided_at === null ? null : x.decided_at.toISOString(),
      createdAt: x.created_at.toISOString(),
    }));
  }

  async portals(tx: TxScope): Promise<readonly PortalHealthRow[]> {
    // one row per portal type of the Wiki (the seven the university table admits), with counts only; an application is a portal's by its university
    const r = await sql<{
      portal_type: string;
      universities: number;
      active: number;
      ready: number;
      submitted: number;
      tickets: number;
    }>`
      SELECT u.primary_portal_type AS portal_type,
             count(DISTINCT u.id)::int AS universities,
             count(DISTINCT a.id) FILTER (WHERE a.status IN ('COLLECTING_DOCS', 'READY_TO_SUBMIT', 'SUBMITTED'))::int AS active,
             count(DISTINCT a.id) FILTER (WHERE a.status = 'READY_TO_SUBMIT')::int AS ready,
             count(DISTINCT a.id) FILTER (WHERE a.status = 'SUBMITTED')::int AS submitted,
             count(DISTINCT t.id)::int AS tickets
        FROM wiki.university u
        LEFT JOIN wiki.program p ON p.university_id = u.id
        LEFT JOIN apps.application a ON a.program_id = p.id
        LEFT JOIN ops.discrepancy_ticket t ON t.application_id = a.id AND t.status IN ('OPEN', 'IN_PROGRESS') AND t.priority IN ('P0', 'P1')
       GROUP BY u.primary_portal_type
       ORDER BY u.primary_portal_type`.execute(toKysely(tx));
    return r.rows.map((x) => ({
      portalType: x.portal_type,
      universities: x.universities,
      activeApplications: x.active,
      readyToSubmit: x.ready,
      submitted: x.submitted,
      openTickets: x.tickets,
    }));
  }
}
