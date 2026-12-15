import { WikiPaidFlagReauditPayload } from '@prometheus/contracts';
import type { InboxTx } from '../ports.js';
import { invalid, noop, type ApplyContext, type ApplyResult } from './result.js';

/** What the re-audit needs of the inbox transaction: the node, its bound target and the run table (a narrower seam than the whole `InboxTx`). */
export type ReauditTx = Pick<InboxTx, 'layers' | 'findBoundCrawlTarget' | 'activeRun' | 'insertCrawlRun'>;

/**
 * The CB-04 paid-flag re-audit (ENG-T7 ruling 5): three distinct paid households called a program-season spec wrong, so the curator re-runs the DUAL-PASS verification of that spec (Agent A
 * extraction, Agent B cross-family verifier, the 0.95 gate) as a `DEEP_VERIFY` run of the crawl target bound to the node. The request is the SYSTEM's (`source = 'CB04_BREAKER'`, no admin, no proof: the
 * row's CHECKs bind the kind to the source), so the run is filed with no admin and never counts against the manual-trigger cap. It re-verifies; it never quarantines and never edits a value: what the
 * verifier finds goes through the same publish gate and quarantine rules as every other run. A spec with no bound target cannot be re-run by a machine (a model never picks a target): the request
 * ends `REJECTED_INVALID / NO_BOUND_TARGET` and the P1 ticket the core raised with it is the human's cue to bind one.
 */
export async function applyPaidFlagReaudit(
  c: Pick<ApplyContext, 'row' | 'admin'> & { readonly tx: ReauditTx },
): Promise<ApplyResult> {
  const parsed = WikiPaidFlagReauditPayload.safeParse(c.row.payload);
  if (!parsed.success || c.admin !== null) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  if ((await c.tx.layers.findNode(p.layer, p.node_key)) === undefined) return invalid('NODE_NOT_FOUND');
  const target = await c.tx.findBoundCrawlTarget(p.layer, p.node_key);
  if (target === undefined) return invalid('NO_BOUND_TARGET');
  // single flight per target: a run (of any mode) is already queued or running, so a second one adds nothing
  if ((await c.tx.activeRun({ runKind: 'CRAWL_TARGET', targetKey: target.targetKey })) !== undefined)
    return noop;
  const inserted = await c.tx.insertCrawlRun({
    requestId: c.row.id,
    runKind: 'CRAWL_TARGET',
    mode: 'DEEP_VERIFY',
    targetKey: target.targetKey,
    countryIso2: target.countryIso2,
    season: p.season,
    adminId: null,
  });
  if (!inserted) return noop;
  return {
    kind: 'APPLIED',
    receipt: { action: 'CRAWL_RUN_TRIGGER', after: { target_key: target.targetKey, mode: 'DEEP_VERIFY' } },
  };
}
