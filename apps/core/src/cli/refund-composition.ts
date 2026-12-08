import { loadOpsConfig } from '@prometheus/config';
import { connectAsRefundCli, type Database } from '@prometheus/db';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import {
  CommerceRunner,
  KyselyRefundApprover,
  ObligationWriter,
  RefundApprovalService,
} from '../modules/commerce/index.js';
import { TicketIncidentSink } from '../modules/ops/index.js';

/**
 * Composition of the INTERIM refund-approval CLI (TC-21 B-5, M-A3 to M-C2): the approver LOGIN (`ops_api_login`: inherits app_core and
 * ops_api, holds ops_admin only through an explicit SET ROLE), the approver adapter and the service. Never imported by the server or
 * the prod composition (a fitness test walks the import graph); migration 0020 drops the SQL function behind it.
 *
 * `OPS_API_DATABASE_URL` is the approver's connection string; the driver is not kicked from here (the running core's tick claims the
 * armed timers).
 */
export async function composeRefundApproval(
  env: Readonly<Record<string, string | undefined>>,
  log: (event: Record<string, unknown>) => void,
): Promise<{ readonly service: RefundApprovalService; readonly db: Database }> {
  const config = loadOpsConfig({ ...env, OPS_DATABASE_URL: env['OPS_API_DATABASE_URL'] });
  const db = await connectAsRefundCli({
    host: config.postgres.host,
    port: config.postgres.port,
    database: config.postgres.database,
    user: config.postgres.user,
    password: config.postgres.password,
    sslmode: config.postgres.sslmode,
    applicationName: 'ops-refund',
    maxConnections: 2,
  });
  const ids = createUuidV7Generator(systemClock);
  const runner = new CommerceRunner(db, undefined, log, { driverPermits: 1 });
  const approver = new KyselyRefundApprover(
    (work) => runner.ops(work),
    ids,
    new ObligationWriter(ids, log),
    new TicketIncidentSink(db, ids),
  );
  return { service: new RefundApprovalService(approver, () => Promise.resolve()), db };
}
