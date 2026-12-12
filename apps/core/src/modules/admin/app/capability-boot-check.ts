import { catalogueDrift } from '../domain/capabilities.js';
import type { AdminStore } from './ports.js';

export class CapabilityCatalogueDriftError extends Error {
  override readonly name = 'CapabilityCatalogueDriftError';
  constructor(readonly problems: readonly string[]) {
    super(`ops.role_permission disagrees with the capability catalogue: ${problems.join('; ')}`);
  }
}

/**
 * The boot check of the ops-api (architect RBAC-CONFIGURABLE revision 2 section 4): the database seed (capability, kind, default roles, ceiling) must equal
 * the code's catalogue, or the service refuses to start. A catalogue that drifted from the table would gate routes on a capability the table does not
 * hold (every caller refused) or the other way round; failing at boot is the loud version of that. Any read error fails closed too (it propagates).
 */
export async function assertCapabilityCatalogue(
  store: Pick<AdminStore, 'readCapabilityRows'>,
): Promise<void> {
  const problems = catalogueDrift(await store.readCapabilityRows());
  if (problems.length > 0) throw new CapabilityCatalogueDriftError(problems);
}
