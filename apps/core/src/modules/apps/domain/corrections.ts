import { isLinkable } from './linkability.js';

/**
 * Corrected documents after submission (founder override FO-T6-2, TC-20 3, TC-21 B-8). A university may flag a submitted document; the
 * student may then upload a corrected one for verification, or not. The application STAYS `SUBMITTED` and its checklist is never touched:
 * the original link is the document that was actually submitted.
 */
export const MAX_CORRECTIONS_PER_24H = 5;
export const CORRECTION_TTL_DAYS = 30;

export interface BoundApplication {
  readonly status: string;
  readonly swap_locked_at: Date | null;
}

/** An OPEN correction request on an item of the slot group, with the status of the item's application. */
export interface OpenCorrection {
  readonly id: string;
  readonly applicationStatus: string;
}

export type UploadTarget =
  | { readonly kind: 'LINKABLE' }
  | { readonly kind: 'CORRECTION'; readonly requestIds: readonly string[] }
  | { readonly kind: 'FROZEN' };

/**
 * Where an upload to a slot group may go. LINKABLE when any bound application can still be changed by a document; else CORRECTION when an
 * OPEN request sits on an item of an application that is `SUBMITTED` (the only state a correction exists in); else FROZEN (409, unchanged).
 * The bypass applies only to a slot group that holds an open correction: every other frozen slot stays frozen.
 */
export function uploadTarget(
  bound: readonly BoundApplication[],
  open: readonly OpenCorrection[],
): UploadTarget {
  if (bound.some(isLinkable)) return { kind: 'LINKABLE' };
  const live = open.filter((c) => c.applicationStatus === 'SUBMITTED');
  return live.length > 0 ? { kind: 'CORRECTION', requestIds: live.map((c) => c.id) } : { kind: 'FROZEN' };
}
