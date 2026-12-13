import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { PaidFlagReauditPort } from '../app/ports.js';
import type { PaidFlagSignal } from '../domain/breakers.js';

/**
 * The re-audit request of CB-04's paid-flag branch, as a P1 ticket in the Wiki family: one OPEN ticket per spec (`uq_ops_ticket_open_dedupe`), so a second 5-minute pass, a second
 * replica or a restart pages nothing new, and a spec whose ticket was closed and is flagged again is paged again. The ticket carries node ids and a count, never a household or a person.
 * Handing the spec to the curator's dual-pass pipeline needs a curator inbox kind of its own; until that lands (T7 M-0.2) the ticket is the whole of the request and a human starts the
 * re-audit. Nothing here quarantines a spec or touches a breaker state.
 */
export class IncidentPaidFlagReaudit implements PaidFlagReauditPort {
  constructor(private readonly incidents: IncidentSinkPort) {}

  async request(signal: PaidFlagSignal): Promise<void> {
    await this.incidents.raise({
      priority: 'P1',
      category: 'WIKI_PAID_FLAG_REAUDIT',
      dedupeKey: incidentKey('cb04-paid-flag', signal.nodeKey),
      summary: {
        layer: 'PROGRAM_SPEC',
        nodeKey: signal.nodeKey,
        season: signal.season,
        households14d: signal.households14d,
      },
    });
  }
}
