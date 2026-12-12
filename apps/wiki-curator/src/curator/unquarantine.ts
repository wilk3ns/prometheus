import type { SliceCard, VerificationDepth, WikiLayer } from '@prometheus/contracts';
import type { ClockPort } from '@prometheus/kernel';
import type { NodeWrite, StoredNode, WikiLayerRepository } from '../persistence/wiki-layer-repository.js';
import { LAYERS } from './layers.js';
import type { Materializer, SliceCardCache } from './materializer.js';
import { pathsOverlap } from './paths.js';
import { DEEP_VERIFIED_MIN_SCORE } from './publish-gate.js';

/**
 * Ops `unquarantine` (ENG-T3 Q3, before the T7 Wiki Studio): the ONLY path that clears a sticky QUARANTINED node
 * (P2: WF-03 / WF-19 never do). Runs as wiki_writer, in one transaction:
 *  1. validates the request (reason >= 20 characters, a well-formed admin handle) and the node (exists, QUARANTINED);
 *  2. validates the citation rules of the target depth against the node's STORED evidence:
 *     BASELINE -> every required path covered by a citation with a non-empty verbatim quote (P1);
 *     DEEP_VERIFIED -> the same plus `verification_score >= 0.950` (the SQL citation trigger backstops it);
 *  3. writes the node at the new depth (optionally `wiki_status = ACTIVE` for programs), appending an immutable
 *     `wiki.node_revision` (`actor = 'HUMAN'`, `reason = "[CLI:<actor>] <reason>"`);
 *  4. re-materialises the Slice Cards in the same transaction, then publishes them to Valkey.
 */
export const MIN_REASON_CHARS = 20;
const ADMIN_HANDLE = /^[a-z0-9][a-z0-9._-]{2,63}$/i;

export type UnquarantineRefusal =
  'NOT_QUARANTINED' | 'REQUIRED_PATH_UNCITED' | 'SCORE_BELOW_THRESHOLD' | 'NODE_UNKNOWN' | 'BAD_REQUEST';

export class UnquarantineError extends Error {
  override readonly name = 'UnquarantineError';
  constructor(
    message: string,
    readonly code: UnquarantineRefusal = 'BAD_REQUEST',
  ) {
    super(message);
  }
}

export interface UnquarantineRequest {
  readonly layer: WikiLayer;
  readonly nodeKey: string;
  readonly season: string;
  readonly depth: Extract<VerificationDepth, 'DEEP_VERIFIED' | 'BASELINE'>;
  readonly activate: boolean;
  readonly actor: string;
  readonly reason: string;
}

export interface UnquarantineDeps {
  readonly layers: WikiLayerRepository;
  readonly materializer: Materializer;
  readonly cards: SliceCardCache;
  readonly clock: ClockPort;
}

export interface UnquarantineResult {
  readonly layer: WikiLayer;
  readonly nodeKey: string;
  readonly depth: VerificationDepth;
  readonly version: number;
  readonly cards: readonly SliceCard[];
}

/** Pure request validation (also used by the CLI before opening a connection). */
export function validateUnquarantineRequest(req: Pick<UnquarantineRequest, 'actor' | 'reason'>): void {
  if (req.reason.trim().length < MIN_REASON_CHARS) {
    throw new UnquarantineError(`--reason must be at least ${MIN_REASON_CHARS} characters`);
  }
  if (!ADMIN_HANDLE.test(req.actor))
    throw new UnquarantineError('--actor must be an admin handle ([a-z0-9._-], 3-64)');
}

/**
 * The pure rules of a release from quarantine, shared by the ops CLI and the backoffice inbox (one rule, two doors): the node must be QUARANTINED, every
 * required path must carry a non-empty verbatim citation, and a DEEP_VERIFIED target needs the stored score. Returns the write that clears it.
 */
export function planRelease<L extends WikiLayer>(
  node: StoredNode<L>,
  req: Pick<UnquarantineRequest, 'depth' | 'activate' | 'reason'> & { readonly byline: string },
  verifiedAt: Date,
): NodeWrite<L> {
  const descriptor = LAYERS[node.layer];
  if (node.depth !== 'QUARANTINED') {
    throw new UnquarantineError(
      `${node.layer} ${node.nodeKey} is ${node.depth}, not QUARANTINED`,
      'NOT_QUARANTINED',
    );
  }
  const quoted = node.citations.filter((c) => c.verbatim_quote.trim() !== '');
  const uncited = descriptor.requiredPaths.filter((p) => !quoted.some((c) => pathsOverlap(c.field_path, p)));
  if (uncited.length > 0) {
    throw new UnquarantineError(
      `required path(s) without a verbatim citation: ${uncited.join(', ')}`,
      'REQUIRED_PATH_UNCITED',
    );
  }
  if (req.depth === 'DEEP_VERIFIED' && (node.score === null || node.score < DEEP_VERIFIED_MIN_SCORE)) {
    throw new UnquarantineError(
      `DEEP_VERIFIED needs verification_score >= ${DEEP_VERIFIED_MIN_SCORE}`,
      'SCORE_BELOW_THRESHOLD',
    );
  }
  return {
    layer: node.layer,
    nodeKey: node.nodeKey,
    fields: node.fields,
    depth: req.depth,
    score: node.score,
    citations: node.citations,
    slotCompleteness: node.slotCompleteness,
    wikiStatus: node.layer === 'PROGRAM_SPEC' && req.activate ? 'ACTIVE' : node.wikiStatus,
    lockedPaths: node.lockedPaths,
    expectedVersion: node.version,
    actor: 'HUMAN',
    reason: `${req.byline} ${req.reason.trim()}`,
    verifiedAt,
    evidenceBasis: 'HUMAN_CLEARANCE',
  };
}

export async function unquarantine(
  deps: UnquarantineDeps,
  req: UnquarantineRequest,
): Promise<UnquarantineResult> {
  validateUnquarantineRequest(req);
  const outcome = await deps.layers.transaction(async (store) => {
    const node = await store.findNode(req.layer, req.nodeKey);
    if (node === undefined) throw new UnquarantineError(`${req.layer} ${req.nodeKey} does not exist`);
    const written = await store.writeNode(
      planRelease(node, { ...req, byline: `[CLI:${req.actor}]` }, deps.clock.now()),
    );
    const materialized = await deps.materializer.materialize(store, req.layer, req.nodeKey, req.season);
    return { version: written.version, materialized };
  });
  await deps.cards.publish(outcome.materialized);
  return {
    layer: req.layer,
    nodeKey: req.nodeKey,
    depth: req.depth,
    version: outcome.version,
    cards: outcome.materialized.cards,
  };
}
