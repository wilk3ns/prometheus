import type { VendorCapabilities } from '@prometheus/config';

/**
 * What a production entry says at boot about capabilities that are OFF but that an operator should know are off (not a refusal: the configuration is legal where it is). `OPS_ALERTS_DISABLED`
 * (ruling P4/P5 section 1): nobody is paged about P0/P1 tickets; they stay in the admin inbox. Pure, so the line is testable without a process.
 */
export function capabilityNotices(
  service: string,
  vendors: Pick<VendorCapabilities, 'opsAlerts'>,
): readonly Record<string, unknown>[] {
  return vendors.opsAlerts
    ? []
    : [
        {
          service,
          event: 'OPS_ALERTS_DISABLED',
          detail: 'ops alerts are off: P0/P1 tickets are not paged (rehearsal only)',
        },
      ];
}
