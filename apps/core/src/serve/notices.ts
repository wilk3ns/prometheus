import type { DocumentChecking, VendorCapabilities } from '@prometheus/config';

/**
 * What a production entry says at boot about capabilities that are OFF but that an operator should know are off (not a refusal: the configuration is legal where it is). Pure, so the lines are testable
 * without a process.
 *   - `OPS_ALERTS_DISABLED` (ruling P4/P5 section 1): nobody is paged about P0/P1 tickets; they stay in the admin inbox.
 *   - `DOCUMENT_CHECKING_DISABLED` (R1 early read M-13): the document pipeline is not composed, so every document route answers 503 and no file is accepted, scanned or stored as clean. The
 *     configuration loader allows it in a rehearsal only; the line makes the state a named fact instead of a silent absence (the deliberate off state of a rehearsal).
 */
export function capabilityNotices(
  service: string,
  vendors: Pick<VendorCapabilities, 'opsAlerts'>,
  documents?: DocumentChecking,
): readonly Record<string, unknown>[] {
  const notices: Record<string, unknown>[] = [];
  if (!vendors.opsAlerts)
    notices.push({
      service,
      event: 'OPS_ALERTS_DISABLED',
      detail: 'ops alerts are off: P0/P1 tickets are not paged (rehearsal only)',
    });
  if (documents !== undefined && !documents.enabled)
    notices.push({
      service,
      event: 'DOCUMENT_CHECKING_DISABLED',
      severity: 'P2',
      detail:
        'document checking is off: every document route answers 503 and no file is accepted, scanned or stored as clean (a rehearsal setting; a live deployment never runs without document checking)',
    });
  return notices;
}
