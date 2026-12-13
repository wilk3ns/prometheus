import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';

/**
 * The economics module's side of the CB-03 channel-spend routes (ENG-T7 M-0 item 2, ENG-T6 F-27), over `econ.channel_spend_daily` as `ops_api` (SELECT, INSERT, UPDATE), INSIDE the admin transaction.
 * One figure per (day, channel, utm_source): a second entry for the same cell CORRECTS it (the entering admin of the last write is kept). `KyselyBreakerInputs.cb03` reads the same table, so an entered
 * spend reaches the breaker on its next evaluation. The admin module declares the port (`ChannelSpendPort`) and never imports this module.
 */
export class KyselyChannelSpend {
  async list(tx: TxScope, days: number, limit: number) {
    const rows = await sql<{
      day: string;
      channel: string;
      utm_source: string;
      spend_usd_micros: string;
      entered_by_admin_id: string;
      created_at: Date;
    }>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, channel, utm_source, spend_usd_micros::text AS spend_usd_micros,
             entered_by_admin_id, created_at
        FROM econ.channel_spend_daily
       WHERE day >= (now() AT TIME ZONE 'UTC')::date - ${days}::integer
       ORDER BY day DESC, channel, utm_source
       LIMIT ${limit}::integer`.execute(toKysely(tx));
    return rows.rows.map((r) => ({
      day: r.day,
      channel: r.channel,
      utmSource: r.utm_source,
      spendUsdMicros: Number(r.spend_usd_micros),
      enteredByAdminId: r.entered_by_admin_id,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async upsert(
    tx: TxScope,
    input: {
      readonly day: string;
      readonly channel: string;
      readonly utmSource: string;
      readonly spendUsdMicros: number;
      readonly adminId: string;
    },
  ): Promise<{ readonly previousMicros: number | null }> {
    const db = toKysely(tx);
    // the cell is read under its row lock first: a correction is audited with the figure it replaced (a second writer of the same cell waits here)
    const previous = (
      await sql<{ spend: string }>`
        SELECT spend_usd_micros::text AS spend FROM econ.channel_spend_daily
         WHERE day = ${input.day}::date AND channel = ${input.channel} AND utm_source = ${input.utmSource} FOR UPDATE`.execute(
        db,
      )
    ).rows[0];
    await sql`
      INSERT INTO econ.channel_spend_daily (day, channel, utm_source, spend_usd_micros, entered_by_admin_id)
      VALUES (${input.day}::date, ${input.channel}, ${input.utmSource}, ${input.spendUsdMicros}::bigint, ${input.adminId}::uuid)
      ON CONFLICT (day, channel, utm_source)
      DO UPDATE SET spend_usd_micros = EXCLUDED.spend_usd_micros, entered_by_admin_id = EXCLUDED.entered_by_admin_id`.execute(
      db,
    );
    return { previousMicros: previous === undefined ? null : Number(previous.spend) };
  }
}
