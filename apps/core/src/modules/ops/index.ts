/**
 * The ops module (T6, architect A-4): the one incident port every module raises through, and its ticket adapter over
 * `ops.discrepancy_ticket`. The admin plane (sessions, step-up, endpoints) arrives with M-C.
 */
export { incidentKey } from './app/incident.js';
export type { Incident, IncidentKey, IncidentSinkPort, PadesFaultReason } from './app/incident.js';
export { TicketIncidentSink } from './infra/ticket-incident-sink.js';
