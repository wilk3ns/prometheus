import type { ExperimentHaltReason, ExperimentStatus } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';

/**
 * The ports of the growth controls of the admin plane (ENG-T7 M-0 item 2): the M8 safe-slot experiments over `tel.product_experiment` and the M6 channel spend over
 * `econ.channel_spend_daily`. Each is implemented by the module that owns the table (`tel`, `econ`) and runs INSIDE the admin transaction; the admin module imports neither.
 */
export interface ExperimentRecord {
  readonly experimentKey: string;
  readonly slotKey: string;
  readonly variants: readonly string[];
  readonly status: ExperimentStatus;
  readonly trafficPct: number;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly stoppedAt: string | null;
  /** Set exactly when the status is HALTED: when, why and on which measured counts WF-15 stopped it. */
  readonly halt: {
    readonly at: string;
    readonly reason: ExperimentHaltReason;
    readonly stats: Readonly<Record<string, unknown>>;
  } | null;
}

export interface ExperimentAdminPort {
  /** Newest first. */
  list(tx: TxScope): Promise<readonly ExperimentRecord[]>;
  /** `EXISTS`: the key is taken. `UNSAFE_SLOT`: the database CHECK refused the slot (the pure rule is the first line, this is the last). */
  insert(
    tx: TxScope,
    input: {
      readonly experimentKey: string;
      readonly slotKey: string;
      readonly variants: readonly string[];
      readonly trafficPct: number;
      readonly adminId: string;
    },
  ): Promise<ExperimentRecord | 'EXISTS' | 'UNSAFE_SLOT'>;
  /** The row under `FOR UPDATE`, or `undefined`. */
  lock(tx: TxScope, experimentKey: string): Promise<ExperimentRecord | undefined>;
  /** Sets the status (stamping `started_at` on the first RUNNING and `stopped_at` on STOPPED) and the traffic; the caller has validated the transition. */
  update(
    tx: TxScope,
    experimentKey: string,
    set: { readonly status: ExperimentStatus; readonly trafficPct: number },
  ): Promise<ExperimentRecord>;
}

export interface ChannelSpendRecord {
  readonly day: string;
  readonly channel: string;
  readonly utmSource: string;
  readonly spendUsdMicros: number;
  readonly enteredByAdminId: string;
  readonly createdAt: string;
}

export interface ChannelSpendPort {
  /** Rows of the last `days` days (UTC), newest day first, at most `limit`. */
  list(tx: TxScope, days: number, limit: number): Promise<readonly ChannelSpendRecord[]>;
  /** Insert-or-correct of one (day, channel, utm_source) cell; `previousMicros` is `null` when the cell is new. */
  upsert(
    tx: TxScope,
    input: {
      readonly day: string;
      readonly channel: string;
      readonly utmSource: string;
      readonly spendUsdMicros: number;
      readonly adminId: string;
    },
  ): Promise<{ readonly previousMicros: number | null }>;
}
