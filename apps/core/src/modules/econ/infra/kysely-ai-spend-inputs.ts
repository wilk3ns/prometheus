import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { AiSpendInputsPort } from '../app/ports.js';
import type { CallSpend } from '../domain/ai-spend-signals.js';

/** The per-call cost facts of WF-15, read under the `app_core` grants (SELECT on the ledger and the budgets). The window is `now()` of the DATABASE. */
export class KyselyAiSpendInputs implements AiSpendInputsPort {
  constructor(private readonly db: Database) {}

  /** Every ledger key of the window that has a budget row, booked = the sum of ALL its ledger rows (a lost hedge leg is a RESERVATION row and a real cost). */
  async budgetedCalls(): Promise<readonly CallSpend[]> {
    const r = await sql<{ call_key: string; booked: string; cap: string }>`
      SELECT l.call_key, sum(l.estimated_cost_usd)::text AS booked, b.cap_usd::text AS cap
        FROM econ.ai_usage_ledger l JOIN econ.call_budget b ON b.call_key = l.call_key
       WHERE l.created_at > now() - interval '24 hours'
       GROUP BY l.call_key, b.cap_usd`.execute(this.db);
    return r.rows.map((x) => ({ callKey: x.call_key, bookedUsd: Number(x.booked), capUsd: Number(x.cap) }));
  }

  async voiceCalls(): Promise<readonly CallSpend[]> {
    const r = await sql<{ call_key: string; booked: string }>`
      SELECT l.call_key, sum(l.estimated_cost_usd)::text AS booked
        FROM econ.ai_usage_ledger l
       WHERE l.subsystem = 'VOICE' AND l.call_key IS NOT NULL AND l.created_at > now() - interval '24 hours'
       GROUP BY l.call_key`.execute(this.db);
    return r.rows.map((x) => ({ callKey: x.call_key, bookedUsd: Number(x.booked), capUsd: null }));
  }
}
