import type { TelemetryRecord } from '../domain/rules.js';

/** Writes drained records as `telemetry_writer` (INSERT only; idempotent on the ids). */
export interface TelemetrySink {
  /** `rejected`: records the database refused for good (a constraint), skipped so they cannot block the ones behind them. */
  write(records: readonly TelemetryRecord[]): Promise<{ readonly rejected: number }>;
}

/** The applicant's analytics switch (`identity.applicant.analytics_opt_out`), READ here; identity owns the write (`PATCH /me/privacy`). */
export interface AnalyticsOptOutPort {
  isOptedOut(applicantId: string): Promise<boolean>;
}

/** Which of the given applicants still exist (an erased applicant is gone: nothing may be stored about it, U-2). */
export interface ApplicantDirectory {
  existing(applicantIds: readonly string[]): Promise<ReadonlySet<string>>;
}

/** The parent's pay link and the order behind it. */
export interface ParentOrderLookup {
  /** The order and the link a pay-link token opens, when the link is the live one of an order that waits for the parent. */
  resolve(token: string): Promise<
    | {
        readonly orderId: string;
        readonly linkId: string;
        /** When the link stops being live: a nonce never outlives it. */
        readonly linkExpiresAt: Date;
        readonly open: boolean;
      }
    | undefined
  >;
  /** Whether THIS link of the order is still the live one: the order waits for the parent, the link is ACTIVE and has not expired. */
  isLive(orderId: string, linkId: string): Promise<boolean>;
}

/** The maintenance functions the application role may run (`tel.*` SECURITY DEFINER functions of migration 0017). */
export interface TelemetryMaintenance {
  ensureMonthlyPartitions(monthsAhead: number): Promise<number>;
  dropExpiredPartitions(): Promise<number>;
  refreshObservatoryViews(): Promise<void>;
  stitchSession(sessionId: string, applicantId: string): Promise<number>;
}
