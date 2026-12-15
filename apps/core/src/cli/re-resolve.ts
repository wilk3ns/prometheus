#!/usr/bin/env node
import { loadOpsAdminCliConfig } from '@prometheus/config';
import { connectAsMigratorCli } from '@prometheus/db';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { KyselyOperatorTx, OperatorReResolveService } from '../modules/admin/index.js';
import { reResolveIn } from '../modules/apps/index.js';
import { ReResolveUsageError, parseReResolveArgs } from './re-resolve-args.js';

/**
 * `pnpm --filter @prometheus/core ops:re-resolve --application <uuid> --note <CODE>` (ENG-T7 M-0 item 2): re-drives WF-02 on an application stuck `PAID_RESOLVING_REQ` or parked in
 * `OPS_REVIEW_REQ` once its Wiki is servable (the same statement as the ops-api's `POST /applications/:id/re-resolve`; the WF-21 sweep starts the new attempt). It runs as
 * `OPS_ADMIN_DATABASE_URL` (`migrator_local` locally) with `SET ROLE migrator`. Exit 0 = re-driven, 2 = usage, 3 = refused (not found, wrong status, still resolving, Wiki not active), 1 = failure.
 * Output carries ids, statuses and the attempt number only.
 */
async function main(): Promise<void> {
  const command = parseReResolveArgs(process.argv.slice(2));
  const config = loadOpsAdminCliConfig(process.env);
  const db = await connectAsMigratorCli({
    host: config.postgres.host,
    port: config.postgres.port,
    database: config.postgres.database,
    user: config.postgres.user,
    password: config.postgres.password,
    sslmode: config.postgres.sslmode,
    applicationName: 're-resolve',
  });
  try {
    const service = new OperatorReResolveService({
      tx: new KyselyOperatorTx(db),
      reResolve: reResolveIn,
      ids: createUuidV7Generator(systemClock),
    });
    const out = await service.run(command.applicationId, command.note);
    console.log(JSON.stringify({ application_id: command.applicationId, ...out }));
    process.exitCode = out.kind === 'DONE' ? 0 : 3;
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof ReResolveUsageError
      ? error.message
      : error instanceof Error
        ? error.name
        : 'unknown failure',
  );
  process.exitCode = error instanceof ReResolveUsageError ? 2 : 1;
});
