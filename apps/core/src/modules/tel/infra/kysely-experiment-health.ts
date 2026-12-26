import { asTxScope, runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { ExperimentHealthPort } from '../app/experiment-guard-service.js';
import type { HaltDecision, VariantHealth } from '../domain/experiment-guard.js';

/** The database side of the experiment guard, as `app_core`: the counts and the halt go through the two definers of 0039 (this role reads no behaviour event and updates no experiment). */
export class KyselyExperimentHealth implements ExperimentHealthPort {
  constructor(
    private readonly db: Database,
    private readonly incidents: IncidentSinkPort,
  ) {}

  async runningKeys(): Promise<readonly string[]> {
    const rows = await this.db
      .selectFrom('tel.product_experiment')
      .select('experiment_key')
      .where('status', '=', 'RUNNING')
      .orderBy('experiment_key')
      .execute();
    return rows.map((r) => r.experiment_key);
  }

  async health(experimentKey: string): Promise<readonly VariantHealth[]> {
    const { rows } =
      await sql<VariantHealth>`SELECT variant, subjects, matured, abandoned FROM tel.experiment_health(${experimentKey})`.execute(
        this.db,
      );
    return rows;
  }

  halt(experimentKey: string, decision: HaltDecision): Promise<boolean> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx) => {
        const { rows } = await sql<{
          halted: boolean;
        }>`SELECT tel.experiment_auto_halt(${experimentKey}, ${decision.reason}, ${JSON.stringify(decision.stats)}::jsonb) AS halted`.execute(
          trx,
        );
        if (rows[0]?.halted !== true) return false;
        await this.incidents.raiseIn(asTxScope(trx), {
          priority: 'P1',
          category: 'EXPERIMENT_HALTED',
          dedupeKey: incidentKey('experiment-halted', experimentKey),
          summary: { experimentKey, reason: decision.reason, stats: decision.stats },
        });
        return true;
      },
      { label: 'experiment-halt' },
    );
  }
}
