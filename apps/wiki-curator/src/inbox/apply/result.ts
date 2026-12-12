import type { WikiLayer } from '@prometheus/contracts';
import type { MaterializeResult } from '../../curator/materializer.js';
import type { InboxRequestRow, InboxTx, ReceiptDraft } from '../ports.js';
import type { CrawlerPolicyEnv } from '@prometheus/kernel';

/** What an apply step needs besides the transaction: the request, who signed it (`null` for the breaker's own request) and the policy. */
export interface ApplyContext {
  readonly tx: InboxTx;
  readonly row: InboxRequestRow;
  readonly admin: { readonly id: string; readonly role: string } | null;
  readonly now: Date;
  readonly policy: CrawlerPolicyEnv;
  readonly log: (event: Record<string, unknown>) => void;
}

/** What an apply step decided. Every step validates BEFORE it writes, so a refusal leaves the transaction clean. */
export type ApplyResult =
  | {
      readonly kind: 'APPLIED';
      readonly receipt: ReceiptDraft;
      /** The node revision the step wrote (`node_revision_id` of the outcome row). */
      readonly revision?: { readonly layer: WikiLayer; readonly nodeKey: string; readonly version: number };
      /** Cards to publish to Valkey after the commit. */
      readonly cards?: MaterializeResult;
    }
  | { readonly kind: 'NOOP_ALREADY' }
  | { readonly kind: 'REJECTED_INVALID' | 'REJECTED_STALE_VERSION'; readonly detail: string };

export const invalid = (detail: string): ApplyResult => ({ kind: 'REJECTED_INVALID', detail });
export const stale = (detail = 'VERSION_MOVED'): ApplyResult => ({ kind: 'REJECTED_STALE_VERSION', detail });
export const noop: ApplyResult = { kind: 'NOOP_ALREADY' };

const SEASON_TAIL = /^[0-9]{4}-(FALL|SPRING)$/;

/** The season a node's cards are compiled for: the signed one, else the tail of a program or country key; `undefined` when neither names one. */
export function seasonOf(row: Pick<InboxRequestRow, 'season' | 'nodeKey'>): string | undefined {
  if (row.season !== null) return row.season;
  const tail = row.nodeKey?.slice(row.nodeKey.lastIndexOf(':') + 1);
  return tail !== undefined && SEASON_TAIL.test(tail) ? tail : undefined;
}
