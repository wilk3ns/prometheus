import type { TelegramStore } from './telegram-ports.js';

/** Five permanent refusals (400) within 10 minutes is a broken bot or payload, not a user's choice (MA3A-C1 ruling 2). */
export const TELEGRAM_SPIKE_THRESHOLD = 5;

/** Structural hook the composition fills with the ops incident port: msg never imports a module. */
export interface TelegramSpikeHook {
  raise(summary: { readonly count10m: number; readonly threshold: number }): Promise<void>;
  resolve(): Promise<void>;
}

export interface TelegramSpikeReport {
  readonly count10m: number;
  readonly count60m: number;
  readonly state: 'RAISED' | 'RESOLVED' | 'QUIET' | 'HOLDING';
}

/**
 * The WF-21 daily/60 s sweep of the Telegram `BAD_REQUEST` spike: at least {@link TELEGRAM_SPIKE_THRESHOLD} in the last 10 minutes raises ONE P1
 * (the dedupe key makes the 60 s repeat a no-op); it auto-resolves only when the whole last hour is clean, so a flapping count cannot churn
 * the ticket. `FORBIDDEN` is excluded by the store's query.
 */
export class TelegramSpikeWatch {
  constructor(
    private readonly store: Pick<TelegramStore, 'badRequestCounts'>,
    private readonly hook: TelegramSpikeHook,
  ) {}

  async run(): Promise<TelegramSpikeReport> {
    const { last10m, last60m } = await this.store.badRequestCounts();
    if (last10m >= TELEGRAM_SPIKE_THRESHOLD) {
      await this.hook.raise({ count10m: last10m, threshold: TELEGRAM_SPIKE_THRESHOLD });
      return { count10m: last10m, count60m: last60m, state: 'RAISED' };
    }
    if (last60m === 0) {
      await this.hook.resolve();
      return { count10m: last10m, count60m: last60m, state: 'RESOLVED' };
    }
    return { count10m: last10m, count60m: last60m, state: last10m === 0 ? 'HOLDING' : 'QUIET' };
  }
}
