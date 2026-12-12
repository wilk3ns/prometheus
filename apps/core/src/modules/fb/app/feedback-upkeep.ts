import type { RateLimitPort } from '@prometheus/infra-ports';
import type { FeedbackStore } from './ports.js';

const HOUR_MS = 3_600_000;

export interface FeedbackUpkeepDeps {
  readonly store: Pick<FeedbackStore, 'purgeParentTokens'>;
  /** The cluster-wide throttle of the task (`SET NX PX`): replicas never repeat each other's pass. */
  readonly rateLimit: RateLimitPort;
}

/**
 * The periodic care of `fb` (run by the 60 s sweep): the parent feedback tokens that expired more than a day ago are deleted (hourly, once per
 * cluster). A table of single-use capability hashes never grows without bound.
 */
export class FeedbackUpkeep {
  constructor(private readonly d: FeedbackUpkeepDeps) {}

  async run(): Promise<{ readonly tokensPurged: number }> {
    if (!(await this.d.rateLimit.startCooldown('fb:upkeep:parent-tokens', HOUR_MS)))
      return { tokensPurged: 0 };
    return { tokensPurged: await this.d.store.purgeParentTokens() };
  }
}
