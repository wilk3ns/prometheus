import type { WikiLayer } from '@prometheus/contracts';
import type { NodeTarget } from '../curator/pipeline.js';
import type { WikiLayerStore } from '../persistence/wiki-layer-repository.js';
import type { WikiRepository } from '../persistence/wiki-repository.js';

/**
 * `wiki-curator revalidate-quarantined --actor <id> --reason <text> [--layer <L>] [--node-id <id>] [--dry-run]`
 * (ENG-T5 4.2): the human-audited way out of a sticky QUARANTINED node. For each selected node it appends a HUMAN
 * `node_revision` receipt (`[CLI:<actor>] <reason>`) and then re-runs the FULL WF-03 dual pass (Agent A, deterministic
 * validators with the citation / entailment gates, cross-family Agent B, publish gate). The command never edits a node:
 * a node leaves quarantine only if the gate passes again; otherwise it is quarantined once more.
 */
export const MIN_REVALIDATE_REASON_CHARS = 10;
const ADMIN_HANDLE = /^[a-z0-9][a-z0-9._-]{2,63}$/i;

export class RevalidateError extends Error {
  override readonly name = 'RevalidateError';
}

export function validateRevalidateRequest(req: { readonly actor: string; readonly reason: string }): void {
  if (req.reason.trim().length < MIN_REVALIDATE_REASON_CHARS)
    throw new RevalidateError(`--reason must be at least ${MIN_REVALIDATE_REASON_CHARS} characters`);
  if (!ADMIN_HANDLE.test(req.actor))
    throw new RevalidateError('--actor must be an admin handle ([a-z0-9._-], 3-64)');
}

export interface RevalidateRequest {
  readonly actor: string;
  readonly reason: string;
  readonly layer?: WikiLayer;
  readonly nodeKey?: string;
  readonly dryRun: boolean;
  /** Season of nodes whose key carries none (CITY, UNIVERSITY, HOUSING); others derive it from their key. */
  readonly season?: string;
}

export interface RevalidateLine {
  readonly layer: WikiLayer;
  readonly nodeKey: string;
  readonly version: number;
  readonly outcome: 'DRY_RUN' | 'UNBOUND_TARGET' | 'NEEDS_SEASON' | 'RERUN' | 'FAILED';
  readonly status?: string;
}

export interface RevalidateDeps {
  readonly layers: Pick<WikiLayerStore, 'listQuarantined' | 'recordHumanReceipt'> & {
    transaction<T>(work: (store: Pick<WikiLayerStore, 'recordHumanReceipt'>) => Promise<T>): Promise<T>;
  };
  readonly targets: Pick<WikiRepository, 'findTargetByKey'>;
  /** The awaited WF-03 dual pass for a target at a node version (a `revalidation` target bypasses sticky quarantine). */
  readonly verify: (target: NodeTarget, version: number) => Promise<{ readonly status: string }>;
  readonly log: (event: Record<string, unknown>) => void;
}

function seasonOf(layer: WikiLayer, nodeKey: string): string | undefined {
  if (layer === 'CITY' || layer === 'UNIVERSITY' || layer === 'HOUSING') return undefined;
  const last = nodeKey.slice(nodeKey.lastIndexOf(':') + 1);
  return /^\d{4}-(FALL|SPRING)$/.test(last) ? last : undefined;
}

export async function revalidateQuarantined(
  deps: RevalidateDeps,
  req: RevalidateRequest,
): Promise<RevalidateLine[]> {
  validateRevalidateRequest(req);
  const nodes = await deps.layers.listQuarantined({
    ...(req.layer === undefined ? {} : { layer: req.layer }),
    ...(req.nodeKey === undefined ? {} : { nodeKey: req.nodeKey }),
  });
  const lines: RevalidateLine[] = [];
  for (const node of nodes) {
    const base = { layer: node.layer, nodeKey: node.nodeKey, version: node.version };
    const season = req.season ?? seasonOf(node.layer, node.nodeKey);
    if (season === undefined) {
      lines.push({ ...base, outcome: 'NEEDS_SEASON' });
      continue;
    }
    const target = await deps.targets.findTargetByKey(node.nodeKey);
    if (target === undefined) {
      lines.push({ ...base, outcome: 'UNBOUND_TARGET' });
      continue;
    }
    if (req.dryRun) {
      lines.push({ ...base, outcome: 'DRY_RUN' });
      continue;
    }
    const receiptRevisionId = await deps.layers.transaction((store) =>
      store.recordHumanReceipt({
        ...base,
        reason: `[CLI:${req.actor}] revalidate-quarantined: ${req.reason.trim()}`,
      }),
    );
    try {
      const result = await deps.verify(
        {
          layer: node.layer,
          nodeKey: node.nodeKey,
          season,
          targetKey: target.targetKey,
          countryIso2: target.countryIso2,
          revalidation: { actor: req.actor, receiptRevisionId },
        },
        node.version,
      );
      lines.push({ ...base, outcome: 'RERUN', status: result.status });
    } catch (error) {
      deps.log({ event: 'WIKI_REVALIDATE_FAILED', severity: 'P2', layer: node.layer, node_id: node.nodeKey });
      lines.push({ ...base, outcome: 'FAILED', status: error instanceof Error ? error.name : 'unknown' });
    }
  }
  return lines;
}
