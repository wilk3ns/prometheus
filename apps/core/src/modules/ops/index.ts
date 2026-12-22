/**
 * The ops module (T6, architect A-4): the one incident port every module raises through, and its ticket adapter over
 * `ops.discrepancy_ticket`. The admin plane (sessions, step-up, endpoints) arrives with M-C.
 */
export { incidentKey } from './app/incident.js';
export { SignatureWatch, SIGNATURE_WATCH_COOLDOWN_MS } from './app/signature-watch.js';
export type {
  Incident,
  IncidentCategory,
  IncidentKey,
  IncidentOncePort,
  IncidentSinkPort,
  RefundRequestSummary,
} from './app/incident.js';
export { TicketIncidentSink } from './infra/ticket-incident-sink.js';
export {
  ALERT_CLAIM_MS,
  TicketAlertDispatcher,
  type AlertReport,
  type AlertSink,
  type TicketAlertStore,
  type UnalertedTicket,
} from './app/alert-dispatcher.js';
export { KyselyAlertThrottle } from './infra/kysely-alert-throttle.js';
export type { AlertThrottle } from './app/alert-throttle.js';
export {
  APPLICANT_WINDOW_HOURS,
  GLOBAL_PAGE_LIMIT,
  GLOBAL_WINDOW_MINUTES,
  renderThrottleDigest,
  throttleVerdict,
  type ThrottleVerdict,
} from './domain/alert-throttle.js';
export { renderTicketAlert, type TicketAlertFacts } from './domain/alert-text.js';
export { readInstanceEpoch } from './infra/kysely-instance-epoch.js';
export { KyselyTicketAlertStore } from './infra/kysely-ticket-alert-store.js';
export { type TicketCounts } from './app/ticket-counts.js';
export {
  DEFAULT_MAX_PASS_PERIODS,
  SWEEP_KEYS,
  SWEEP_STALE_REPEAT_MS,
  SweepNoProgressError,
  SweepNotSeededError,
  SweepStaleGuard,
  WATERMARK_SAFETY_MARGIN_MS,
  type SweepCursor,
  type SweepKey,
  type SweepState,
  type SweepWatermarkPort,
} from './app/sweep-watermark.js';
export { KyselySweepWatermark } from './infra/kysely-sweep-watermark.js';
export {
  AUDIT_BATCH,
  AssertionAuditor,
  type AssertionAuditorDeps,
  type AssertionAuditStore,
  type AuditReason,
  type AuditReport,
  type StoredAssertion,
} from './app/assertion-auditor.js';
export { KyselyAssertionAuditStore } from './infra/kysely-assertion-audit-store.js';
