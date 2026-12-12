import type { Database } from '@prometheus/db';

/** The database instance id (`ops.instance_epoch`, a one-row table created by 0019): prefixes the Valkey blueprint cache keys. */
export async function readInstanceEpoch(db: Database): Promise<string> {
  const rows = await db.selectFrom('ops.instance_epoch').select('id').execute();
  const [row, ...extra] = rows;
  if (row === undefined || extra.length > 0)
    throw new Error(`ops.instance_epoch must hold exactly one row, found ${rows.length}`);
  return row.id;
}
