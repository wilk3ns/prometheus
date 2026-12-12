/** The two kinds a retention clock arms (F-17); the same list cancels them again. */
export const PURGE_TIMER_KINDS = ['VAULT_PURGE_WARNING_7D', 'VAULT_PURGE_DUE'] as const;

/** One `apps.due_timer` of a clock (structurally a `NewTimer` of the apps module: the vault domain imports no other module). */
export interface PurgeTimer {
  readonly kind: (typeof PURGE_TIMER_KINDS)[number];
  readonly dedupeKey: string;
  readonly targetId: string;
  readonly payload: { readonly purge_after_epoch: number };
  readonly runAt: Date;
}

const WARNING_LEAD_MS = 7 * 86_400_000;

/**
 * The two timers of one clock (F-17): the 7-day warning and the hard purge, both keyed by the clock's epoch second so a clock that moves arms new
 * timers and the stale ones fire as no-ops. `purgeAfter` is whole-second by `chk_document_purge_after_whole_second`.
 */
export function purgeTimersOf(documentId: string, purgeAfter: Date): PurgeTimer[] {
  const epoch = Math.floor(purgeAfter.getTime() / 1000);
  const payload = { purge_after_epoch: epoch };
  return [
    {
      kind: 'VAULT_PURGE_WARNING_7D',
      dedupeKey: `vault-purge-warn:${documentId}:${epoch}`,
      targetId: documentId,
      payload,
      runAt: new Date(purgeAfter.getTime() - WARNING_LEAD_MS),
    },
    {
      kind: 'VAULT_PURGE_DUE',
      dedupeKey: `vault-purge:${documentId}:${epoch}`,
      targetId: documentId,
      payload,
      runAt: purgeAfter,
    },
  ];
}
