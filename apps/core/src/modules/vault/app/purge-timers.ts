import { toUuid } from '../../../durable/durable-types.js';
import { durableKey } from '../../../durable/keys.js';
import type { NoticePort, TimerHandler, TimerKind } from '../../apps/index.js';

/** What the purge handlers need of the document store (the CAS lives in SQL: see `purgeDue`). */
export interface PurgeTimerStore {
  purgeDue(documentId: string, purgeAfterEpoch: number): Promise<'PURGED' | 'STALE'>;
  purgeWarningTarget(
    documentId: string,
    purgeAfterEpoch: number,
  ): Promise<{ readonly applicantId: string; readonly purgeAfter: Date } | undefined>;
}

const epochOf = (payload: Readonly<Record<string, unknown>>): number | undefined => {
  const e = payload['purge_after_epoch'];
  return typeof e === 'number' && Number.isSafeInteger(e) ? e : undefined;
};

/**
 * WF-21 handlers of the vault retention clocks (TC-19 F-17, TC-20 H-01). A timer is armed per document with the epoch second its clock read;
 * the handler acts only while the clock STILL reads that second (a moved or cleared clock is a stale fire: logged, never a deletion).
 *  - `VAULT_PURGE_WARNING_7D`: ONE `msg.vault_purge_7d_notice` per applicant and clock (the notice key is applicant + epoch, so the many
 *    documents of one applicant share it);
 *  - `VAULT_PURGE_DUE`: the CAS hard purge.
 */
export function vaultPurgeHandlers(deps: {
  readonly store: PurgeTimerStore;
  readonly notices: NoticePort;
  readonly log: (event: Record<string, unknown>) => void;
}): Partial<Record<TimerKind, TimerHandler>> {
  return {
    VAULT_PURGE_WARNING_7D: async (t) => {
      const epoch = epochOf(t.payload);
      const target = epoch === undefined ? undefined : await deps.store.purgeWarningTarget(t.targetId, epoch);
      if (epoch === undefined || target === undefined) {
        deps.log({ event: 'VAULT_PURGE_STALE', severity: 'P3', documentId: t.targetId, kind: t.kind });
        return;
      }
      await deps.notices.send({
        kind: 'VAULT_PURGE_NOTICE',
        dedupeKey: durableKey('notice:vault-purge', toUuid(target.applicantId), epoch),
        applicantId: toUuid(target.applicantId),
        purgeEpoch: epoch,
      });
    },
    VAULT_PURGE_DUE: async (t) => {
      const epoch = epochOf(t.payload);
      const outcome = epoch === undefined ? 'STALE' : await deps.store.purgeDue(t.targetId, epoch);
      if (outcome === 'STALE')
        deps.log({ event: 'VAULT_PURGE_STALE', severity: 'P3', documentId: t.targetId, kind: t.kind });
      else deps.log({ event: 'VAULT_PURGED', severity: 'P3', documentId: t.targetId, via: 'TIMER' });
    },
  };
}
