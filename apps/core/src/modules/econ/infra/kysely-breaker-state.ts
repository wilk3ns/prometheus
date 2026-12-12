import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { BreakerStatePort } from '../app/ports.js';
import {
  BREAKER_IDS,
  type BreakerEvaluation,
  type BreakerId,
  type BreakerState,
} from '../domain/breakers.js';

const isState = (s: string): s is BreakerState => s === 'GREEN' || s === 'YELLOW' || s === 'RED';

/** `econ.breaker_state` (SELECT) and the definer that is the core's only way to change it. */
export class KyselyBreakerState implements BreakerStatePort {
  constructor(private readonly db: Database) {}

  async current(): Promise<ReadonlyMap<BreakerId, BreakerState>> {
    const rows = (
      await sql<{
        breaker_id: string;
        state: string;
      }>`SELECT breaker_id, state FROM econ.breaker_state`.execute(this.db)
    ).rows;
    const out = new Map<BreakerId, BreakerState>();
    for (const r of rows) {
      const id = BREAKER_IDS.find((b) => b === r.breaker_id);
      if (id !== undefined && isState(r.state)) out.set(id, r.state);
    }
    return out;
  }

  async record(evaluation: BreakerEvaluation): Promise<BreakerState> {
    const row = (
      await sql<{ state: string }>`
        SELECT econ.record_breaker_evaluation(${evaluation.id}, ${evaluation.state}, ${JSON.stringify(evaluation.metrics)}::jsonb,
                                              ${[...evaluation.tripFlags]}::text[]) AS state`.execute(this.db)
    ).rows[0];
    if (row === undefined || !isState(row.state))
      throw new Error('record_breaker_evaluation returned no state');
    return row.state;
  }
}
