/**
 * Whether a document may still change an application (TC-18 6.4): documents are being collected for it and it is not locked for
 * submission. The one predicate behind the checklist link (`linkDocumentIn`) and the frozen-slot gate of the upload routes.
 */
export const LINKABLE_STATUSES: readonly string[] = ['COLLECTING_DOCS', 'READY_TO_SUBMIT'];

export const isLinkable = (app: { readonly status: string; readonly swap_locked_at: Date | null }): boolean =>
  LINKABLE_STATUSES.includes(app.status) && app.swap_locked_at === null;

/** A slot group is frozen when no application bound to it through a checklist item is linkable (a group bound to nothing is frozen). */
export const isSlotGroupFrozen = (
  boundApplications: readonly { readonly status: string; readonly swap_locked_at: Date | null }[],
): boolean => !boundApplications.some(isLinkable);
