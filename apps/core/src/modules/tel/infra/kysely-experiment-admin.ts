import { type ExperimentHaltReason, type ExperimentStatus } from '@prometheus/contracts';
import { pgErrorConstraint, pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';

interface ExperimentRow {
  readonly experiment_key: string;
  readonly slot_key: string;
  readonly variants_json: unknown;
  readonly status: string;
  readonly traffic_pct: number;
  readonly created_at: Date;
  readonly started_at: Date | null;
  readonly stopped_at: Date | null;
  readonly halted_at: Date | null;
  readonly halt_reason: string | null;
  readonly halt_stats: unknown;
}

const COLUMNS = [
  'experiment_key',
  'slot_key',
  'variants_json',
  'status',
  'traffic_pct',
  'created_at',
  'started_at',
  'stopped_at',
  'halted_at',
  'halt_reason',
  'halt_stats',
] as const;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

function record(r: ExperimentRow) {
  return {
    experimentKey: r.experiment_key,
    slotKey: r.slot_key,
    variants: r.variants_json as readonly string[],
    status: r.status as ExperimentStatus,
    trafficPct: r.traffic_pct,
    createdAt: r.created_at.toISOString(),
    startedAt: iso(r.started_at),
    stoppedAt: iso(r.stopped_at),
    halt:
      r.halted_at === null
        ? null
        : {
            at: r.halted_at.toISOString(),
            reason: r.halt_reason as ExperimentHaltReason,
            stats: r.halt_stats as Readonly<Record<string, unknown>>,
          },
  };
}

/**
 * The telemetry module's side of the M8 safe-slot experiment routes (ENG-T7 M-0 item 2), over `tel.product_experiment` as `ops_api` (SELECT, INSERT, and UPDATE of status / traffic / started_at /
 * stopped_at only), INSIDE the admin transaction. The admin module declares the port (`ExperimentAdminPort`) and never imports this module; the composition wires the two. The slot rule is the table's CHECK
 * `chk_experiment_safe_slot_prefix`: a refusal of it is reported as `UNSAFE_SLOT`, so the route answers 422 whichever line caught it.
 */
export class KyselyExperimentAdmin {
  async list(tx: TxScope) {
    const rows = await toKysely(tx)
      .selectFrom('tel.product_experiment')
      .select(COLUMNS)
      .orderBy('created_at', 'desc')
      .orderBy('experiment_key')
      .limit(200)
      .execute();
    return rows.map(record);
  }

  async insert(
    tx: TxScope,
    input: {
      readonly experimentKey: string;
      readonly slotKey: string;
      readonly variants: readonly string[];
      readonly trafficPct: number;
      readonly adminId: string;
    },
  ) {
    const db = toKysely(tx);
    // a savepoint keeps the admin transaction usable after a refused INSERT, so the caller can still audit nothing and answer 4xx cleanly
    await sql`SAVEPOINT experiment_insert`.execute(db);
    try {
      const row = await db
        .insertInto('tel.product_experiment')
        .values({
          experiment_key: input.experimentKey,
          slot_key: input.slotKey,
          variants_json: JSON.stringify(input.variants),
          traffic_pct: input.trafficPct,
          created_by_admin_id: input.adminId,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await sql`RELEASE SAVEPOINT experiment_insert`.execute(db);
      return record(row);
    } catch (error) {
      await sql`ROLLBACK TO SAVEPOINT experiment_insert`.execute(db);
      const code = pgErrorCode(error);
      if (code === '23505') return 'EXISTS' as const;
      if (code === '23514' && pgErrorConstraint(error) === 'chk_experiment_safe_slot_prefix')
        return 'UNSAFE_SLOT' as const;
      throw error;
    }
  }

  async lock(tx: TxScope, experimentKey: string) {
    const row = await toKysely(tx)
      .selectFrom('tel.product_experiment')
      .select(COLUMNS)
      .where('experiment_key', '=', experimentKey)
      .forUpdate()
      .executeTakeFirst();
    return row === undefined ? undefined : record(row);
  }

  async update(
    tx: TxScope,
    experimentKey: string,
    set: { readonly status: ExperimentStatus; readonly trafficPct: number },
  ) {
    const row = await toKysely(tx)
      .updateTable('tel.product_experiment')
      .set({
        status: set.status,
        traffic_pct: set.trafficPct,
        started_at: sql`CASE WHEN ${set.status}::text <> 'DRAFT' THEN coalesce(started_at, now()) ELSE started_at END`,
        stopped_at: sql`CASE WHEN ${set.status}::text = 'STOPPED' THEN now() ELSE stopped_at END`,
      })
      .where('experiment_key', '=', experimentKey)
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    return record(row);
  }
}
