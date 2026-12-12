import type { Database } from '@prometheus/db';
import type { CounterPort } from '@prometheus/infra-ports';
import { sql } from 'kysely';
import type { CounselorGlobalGate } from '../app/ports.js';
import { COUNSELOR_DAILY_BREAKER } from '../domain/quota.js';

const DAY_SECONDS = 3 * 86_400;

/**
 * The global daily COUNSELOR gate (TC-19 F-12.6). Two signals, either closes it: the authoritative `econ.breaker_state` row `COUNSELOR_DAILY`
 * (RED; `WF-15` evaluates it from the ledger in M-C3) and the per-turn Valkey fast path, `INCRBY counselor:spend:<yyyymmdd>` in micros, which
 * closes at the Red line the moment the day's spend reaches it, without waiting for the evaluation. A counter outage is not a breaker: the
 * per-turn budget and the per-applicant quota still hold.
 */
export class CounselorGate implements CounselorGlobalGate {
  constructor(
    private readonly db: Database,
    private readonly counter: CounterPort,
    private readonly now: () => Date,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  private key(): string {
    return `counselor:spend:${this.now().toISOString().slice(0, 10).replaceAll('-', '')}`;
  }

  async isOpen(): Promise<boolean> {
    const state = (
      await sql<{
        state: string;
      }>`SELECT state FROM econ.breaker_state WHERE breaker_id = 'COUNSELOR_DAILY'`.execute(this.db)
    ).rows[0];
    if (state?.state === 'RED') return false;
    try {
      return (await this.counter.get(this.key())) < COUNSELOR_DAILY_BREAKER.redMicros;
    } catch {
      this.log({ event: 'COUNSELOR_SPEND_COUNTER_DOWN', severity: 'P3' });
      return true;
    }
  }

  async recordSpend(micros: number): Promise<void> {
    if (micros > 0) await this.counter.incrBy(this.key(), micros, DAY_SECONDS);
  }
}
