/**
 * The telemetry engine (T6 M-B2, ENG-T6 5.2 `tel`, "Observatory" intake): a synchronous zero-PII gate, a Valkey stream, a 3 s drain that writes as
 * `telemetry_writer`, partition upkeep and the opt-out switch. Server-authoritative events (enums only) come from `TelemetryService.emitServerEvent`.
 */
export {
  TelemetryService,
  PTN_TTL_SECONDS,
  type IngestContext,
  type TelemetryServiceDeps,
} from './app/telemetry-service.js';
export { ServerEventEmitter, type ServerEventEmitterDeps } from './app/server-event-emitter.js';
export {
  TelemetryDrain,
  DRAIN_BATCH,
  DRAIN_INTERVAL_MS,
  DRAIN_LAG_ALERT_MS,
  DRAIN_LAG_ALERT_REPEAT_MS,
  type TelemetryDrainDeps,
} from './app/telemetry-drain.js';
export { TelemetryUpkeep, PARTITIONS_AHEAD } from './app/telemetry-upkeep.js';
export type {
  AnalyticsOptOutPort,
  ParentOrderLookup,
  TelemetryMaintenance,
  TelemetrySink,
} from './app/ports.js';
export { KyselyExperimentAdmin } from './infra/kysely-experiment-admin.js';
export { ExperimentGuard, type ExperimentHealthPort } from './app/experiment-guard-service.js';
export { KyselyExperimentHealth } from './infra/kysely-experiment-health.js';
export { KyselyTelemetrySink } from './infra/kysely-telemetry-sink.js';
export { KyselyTelemetryMaintenance, KyselyAnalyticsOptOut } from './infra/kysely-telemetry-maintenance.js';
export {
  TelemetryRecordSchema,
  parseTelemetryRecord,
  MAX_RECORD_JSON_CHARS,
} from './domain/record-schema.js';
export { telemetryRoutes, type TelemetryRouteDeps } from './http/routes.js';
export {
  SERVER_EVENT_NAMES,
  TELEMETRY_STREAM,
  TELEMETRY_STREAM_MAXLEN,
  TelemetryRejectedError,
  assertClientAuthority,
  assertZeroPiiOrSecrets,
  clampOccurredAt,
  recordOf,
  utcDayStart,
  type TelemetryRecord,
} from './domain/rules.js';
export { FUNNEL_WATERFALL_STEPS, type FunnelWaterfallStep } from './domain/funnel-steps.js';
