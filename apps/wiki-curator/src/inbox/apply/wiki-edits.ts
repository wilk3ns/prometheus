import {
  Citation,
  WikiDisplayNamesPayload,
  WikiHumanEditPayload,
  WikiManualQuarantinePayload,
  WikiSchemaDecisionPayload,
  WikiUnquarantinePayload,
  type WikiLayer,
} from '@prometheus/contracts';
import { DomainAllowlist } from '../../crawler/allowlist.js';
import { LAYERS, safeParseFields } from '../../curator/layers.js';
import { getPath, hasPath, pathsOverlap, sameValue, withPath } from '../../curator/paths.js';
import { planRelease, UnquarantineError } from '../../curator/unquarantine.js';
import type { QuarantineReasonCode } from '../../curator/quarantine-reason.js';
import { invalid, noop, seasonOf, stale, type ApplyContext, type ApplyResult } from './result.js';

/**
 * The five Wiki actions of the backoffice (architect C1 section 5.2). Each step runs in the request's `wiki_writer` transaction AFTER the proof held, and
 * validates before it writes: a refusal returns without touching the database, so the transaction that records the outcome is clean. Writes go through the same
 * `WikiLayerStore` as the AI pipeline (versioned, one `node_revision` each), with `actor = 'HUMAN'`.
 */
const byline = (c: ApplyContext): string =>
  `[${c.admin === null ? c.row.source : `backoffice:${c.admin.id}`}] ${c.row.reason.trim()}`;

/** Cards are compiled for a season: a layer that feeds a card needs one, named by the request or by the key. */
const lacksSeason = (layer: WikiLayer, c: ApplyContext): boolean =>
  LAYERS[layer].card !== undefined && seasonOf(c.row) === undefined;

async function materialize(c: ApplyContext, layer: WikiLayer, nodeKey: string) {
  const season = seasonOf(c.row);
  return season === undefined
    ? undefined
    : c.tx.materializer.materialize(c.tx.layers, layer, nodeKey, season);
}

export async function applyHumanEdit(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiHumanEditPayload.safeParse(c.row.payload);
  if (!parsed.success) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  const descriptor = LAYERS[p.layer];
  if (lacksSeason(p.layer, c)) return invalid('SEASON_REQUIRED');
  const node = await c.tx.layers.findNode(p.layer, p.node_key);
  if (node === undefined) return invalid('NODE_NOT_FOUND');
  // a node's identity (what it IS) is never edited; only its facts are
  if (descriptor.identityPaths.some((identity) => pathsOverlap(identity, p.field_path)))
    return invalid('IDENTITY_PATH');
  if (!hasPath(node.fields, p.field_path)) return invalid('FIELD_PATH_UNKNOWN');
  if (node.version !== p.expected_version) return stale();
  // the citation gate (ADR-020): the editor cites an OFFICIAL source, exactly as the AI curator must
  const allowlist = new DomainAllowlist(await c.tx.loadAllowlist());
  if (!allowlist.allows(new URL(p.source_url))) return invalid('SOURCE_NOT_ALLOWLISTED');
  const before = getPath(node.fields, p.field_path);
  if (sameValue(before, p.value) && node.lockedPaths.includes(p.field_path)) return noop;
  const fields = safeParseFields(p.layer, withPath(node.fields, p.field_path, p.value));
  if (fields === undefined) return invalid('VALUE_SCHEMA');
  const citation = Citation.safeParse({
    field_path: p.field_path,
    snapshot_id: null,
    source_url: p.source_url,
    verbatim_quote: p.verbatim_quote,
    retrieved_at: c.now.toISOString(),
  });
  if (!citation.success) return invalid('CITATION_SCHEMA');
  const written = await c.tx.layers.writeNode({
    layer: p.layer,
    nodeKey: p.node_key,
    fields,
    depth: node.depth,
    score: node.score,
    citations: [...node.citations.filter((x) => x.field_path !== p.field_path), citation.data],
    slotCompleteness: node.slotCompleteness,
    wikiStatus: node.wikiStatus,
    lockedPaths: [...new Set([...node.lockedPaths, p.field_path])],
    expectedVersion: node.version,
    actor: 'HUMAN',
    reason: byline(c),
    // an edit of one field does not re-verify the node: the field's own time is its citation's `retrieved_at` and the revision's `created_at`
    verifiedAt: node.verifiedAt,
    evidenceBasis: 'HUMAN_EDIT',
  });
  const revisionId = await c.tx.revisionId(p.layer, p.node_key, written.version);
  const cards = await materialize(c, p.layer, p.node_key);
  return {
    kind: 'APPLIED',
    receipt: {
      action: 'FIELD_EDIT',
      layer: p.layer,
      nodeKey: p.node_key,
      ...(p.season === undefined ? {} : { season: p.season }),
      fieldPath: p.field_path,
      before,
      after: p.value,
      lockApplied: true,
      sourceUrl: p.source_url,
      verbatimQuote: p.verbatim_quote,
      ...(revisionId === undefined ? {} : { nodeRevisionId: revisionId }),
    },
    revision: { layer: p.layer, nodeKey: p.node_key, version: written.version },
    ...(cards === undefined ? {} : { cards }),
  };
}

export async function applyUnquarantine(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiUnquarantinePayload.safeParse(c.row.payload);
  if (!parsed.success) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  if (lacksSeason(p.layer, c)) return invalid('SEASON_REQUIRED');
  const node = await c.tx.layers.findNode(p.layer, p.node_key);
  if (node === undefined) return invalid('NODE_NOT_FOUND');
  // the desired state already holds: somebody released it first
  if (node.depth !== 'QUARANTINED') return noop;
  if (node.version !== p.expected_version) return stale();
  let release;
  try {
    // a human release restores BASELINE: DEEP_VERIFIED is earned only by a fresh dual-pass verification; a spec is matchable again (ACTIVE)
    release = planRelease(
      node,
      {
        depth: 'BASELINE',
        activate: true,
        reason: c.row.reason,
        byline: `[backoffice:${c.admin?.id ?? ''}]`,
      },
      c.now,
    );
  } catch (error) {
    if (error instanceof UnquarantineError) return invalid(error.code);
    throw error;
  }
  const written = await c.tx.layers.writeNode(release);
  const revisionId = await c.tx.revisionId(p.layer, p.node_key, written.version);
  const cards = await materialize(c, p.layer, p.node_key);
  return {
    kind: 'APPLIED',
    receipt: {
      action: 'UNQUARANTINE',
      layer: p.layer,
      nodeKey: p.node_key,
      ...(p.season === undefined ? {} : { season: p.season }),
      ...(revisionId === undefined ? {} : { nodeRevisionId: revisionId }),
    },
    revision: { layer: p.layer, nodeKey: p.node_key, version: written.version },
    ...(cards === undefined ? {} : { cards }),
  };
}

/** QUARANTINE_URGENT: from a founder's step-up (MANUAL_QUARANTINE) or from the CB-04 breaker (`CB04_REFUND_SIGNAL`, no proof). */
export async function applyQuarantineUrgent(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiManualQuarantinePayload.safeParse(c.row.payload);
  if (!parsed.success) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  if (lacksSeason(p.layer, c)) return invalid('SEASON_REQUIRED');
  const node = await c.tx.layers.findNode(p.layer, p.node_key);
  if (node === undefined) return invalid('NODE_NOT_FOUND');
  if (node.depth === 'QUARANTINED') return noop;
  const reasonCode: QuarantineReasonCode = c.admin === null ? 'CB04_REFUND_SIGNAL' : 'MANUAL_QUARANTINE';
  // read BEFORE the write: a quarantined spec stops being ACTIVE in the same statement
  const hidden = await c.tx.layers.countActiveSpecsHiddenBy(p.layer, p.node_key, seasonOf(c.row) ?? '');
  const version = await c.tx.layers.quarantineNode({
    layer: p.layer,
    nodeKey: p.node_key,
    expectedVersion: node.version,
    actor: 'HUMAN',
    reason: byline(c),
    reasonCode,
    evidence: { request_id: c.row.id, source: c.row.source },
  });
  c.log({
    event: 'WIKI_QUARANTINE_BLAST_RADIUS',
    severity: 'P1',
    layer: p.layer,
    node_id: p.node_key,
    quarantine_reason_code: reasonCode,
    hidden_active_programs_count: hidden,
  });
  const revisionId = await c.tx.revisionId(p.layer, p.node_key, version);
  const cards = await materialize(c, p.layer, p.node_key);
  return {
    kind: 'APPLIED',
    receipt: {
      action: 'MANUAL_QUARANTINE',
      layer: p.layer,
      nodeKey: p.node_key,
      ...(p.season === undefined ? {} : { season: p.season }),
      ...(revisionId === undefined ? {} : { nodeRevisionId: revisionId }),
    },
    revision: { layer: p.layer, nodeKey: p.node_key, version },
    ...(cards === undefined ? {} : { cards }),
  };
}

export async function applySchemaDecision(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiSchemaDecisionPayload.safeParse(c.row.payload);
  if (!parsed.success || c.admin === null) return invalid('PAYLOAD_SCHEMA');
  const decided = await c.tx.decideSchemaCandidate({
    candidateId: parsed.data.candidate_id,
    decision: parsed.data.decision,
    adminId: c.admin.id,
    requestId: c.row.id,
  });
  if (decided === 'UNKNOWN') return invalid('CANDIDATE_UNKNOWN');
  if (decided === 'NOT_PROPOSED') return invalid('CANDIDATE_NOT_PROPOSED');
  if (decided === 'SAME_DECISION') return noop;
  return {
    kind: 'APPLIED',
    receipt: {
      action: 'SCHEMA_DECISION',
      after: { candidate_id: parsed.data.candidate_id, decision: parsed.data.decision },
    },
  };
}

export async function applyDisplayNames(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiDisplayNamesPayload.safeParse(c.row.payload);
  if (!parsed.success) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  const done = await c.tx.setDisplayNames({
    universityId: p.node_key,
    expectedVersion: p.expected_version,
    names: p.display_names,
    reason: byline(c),
  });
  if (done === 'UNKNOWN') return invalid('NODE_NOT_FOUND');
  if (done === 'STALE') return stale();
  if (done === 'SAME') return noop;
  const cards = await materialize(c, 'UNIVERSITY', p.node_key);
  return {
    kind: 'APPLIED',
    receipt: {
      action: 'DISPLAY_NAMES',
      layer: 'UNIVERSITY',
      nodeKey: p.node_key,
      after: p.display_names,
      nodeRevisionId: done.revisionId,
    },
    revision: { layer: 'UNIVERSITY', nodeKey: p.node_key, version: done.version },
    ...(cards === undefined ? {} : { cards }),
  };
}
