import type { TelemetryRecord } from '../domain/rules.js';

/** Writes drained records as `telemetry_writer` (INSERT only; idempotent on the ids). */
export interface TelemetrySink {
  /** `rejected`: records the database refused for good (a constraint), skipped so they cannot block the ones behind them. */
  write(records: readonly TelemetryRecord[]): Promise<{ readonly rejected: number }>;
}

/** The applicant's analytics switch (`identity.applicant.analytics_opt_out`). */
export interface AnalyticsOptOutPort {
  isOptedOut(applicantId: string): Promise<boolean>;
  set(applicantId: string, optOut: boolean): Promise<void>;
}

/** The parent's pay link and the order behind it. */
export interface ParentOrderLookup {
  /** The order a pay-link token opens, and whether it is still waiting for the parent. */
  resolve(token: string): Promise<{ readonly orderId: string; readonly open: boolean } | undefined>;
  /** Whether an order is still waiting for the parent (not paid, not revoked or closed). */
  isOpen(orderId: string): Promise<boolean>;
}

/** The maintenance functions the application role may run (`tel.*` SECURITY DEFINER functions of migration 0017). */
export interface TelemetryMaintenance {
  ensureMonthlyPartitions(monthsAhead: number): Promise<number>;
  dropExpiredPartitions(): Promise<number>;
  refreshObservatoryViews(): Promise<void>;
  stitchSession(sessionId: string, applicantId: string): Promise<number>;
}
