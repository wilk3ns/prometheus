import type { RateLimitPort } from '@prometheus/infra-ports';
import type { TelemetryMaintenance } from './ports.js';

/** The current month and 3 ahead (`0017` pre-creates them once; this keeps them coming). */
export const PARTITIONS_AHEAD = 3;
const HOUR_MS = 3_600_000;
const REFRESH_MS = 5 * 60_000;

export interface TelemetryUpkeepDeps {
  readonly maintenance: TelemetryMaintenance;
  /** The cluster-wide throttle of each task (`SET NX PX`): replicas never repeat each other's pass. */
  readonly rateLimit: RateLimitPort;
}

/**
 * The periodic care of `tel` (run by the 60 s sweep): monthly partitions ahead (hourly), the 90 d / 180 d purge (hourly), and the Observatory
 * views `REFRESH ... CONCURRENTLY` (every 5 minutes). Each task claims its own cooldown first, so N replicas do the work once.
 */
export class TelemetryUpkeep {
  constructor(private readonly d: TelemetryUpkeepDeps) {}

  async run(): Promise<{
    readonly partitionsCreated: number;
    readonly partitionsDropped: number;
    readonly refreshed: boolean;
  }> {
    let partitionsCreated = 0;
    let partitionsDropped = 0;
    let refreshed = false;
    if (await this.d.rateLimit.startCooldown('tel:upkeep:partitions', HOUR_MS))
      partitionsCreated = await this.d.maintenance.ensureMonthlyPartitions(PARTITIONS_AHEAD);
    if (await this.d.rateLimit.startCooldown('tel:upkeep:purge', HOUR_MS))
      partitionsDropped = await this.d.maintenance.dropExpiredPartitions();
    if (await this.d.rateLimit.startCooldown('tel:upkeep:refresh', REFRESH_MS)) {
      await this.d.maintenance.refreshObservatoryViews();
      refreshed = true;
    }
    return { partitionsCreated, partitionsDropped, refreshed };
  }
}
