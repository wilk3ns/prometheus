/**
 * What a settlement handler tells the driver (ENG-T4 §4.1 item 1). `DONE` and `FENCE_LOST` need nothing more: the
 * handler already settled in its own commit, or a newer claim / an ops resolution owns the row. The other three are
 * applied by the driver through the obligation queue, fenced by `attempts`.
 */
export type HandlerOutcome =
  | { readonly kind: 'DONE' }
  | { readonly kind: 'FENCE_LOST' }
  /** Transient failure: `consecutive_failures + 1`, next attempt after the kind's backoff (T-REARM). */
  | { readonly kind: 'REARM'; readonly error: string }
  /** Not a failure: look again after `ms` (a re-attach raced the close, a cancel hit an unexpected state). */
  | { readonly kind: 'RETIME'; readonly ms: number }
  /** The vendor accepted the work and will finish it: poll later without counting a failure. */
  | { readonly kind: 'VENDOR_PENDING'; readonly pollMs: number; readonly refundId?: string };
