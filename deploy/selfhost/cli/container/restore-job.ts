// The two parts of a restore that are APPLICATION logic, run with the application's own code and its own database login (`app_core`): replaying erasures and verifying the compliance chains.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { asTxScope, connectAs, toKysely } from '@prometheus/db';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import {
  CommerceRunner,
  replayErasureIn,
} from '../../../../apps/core/src/modules/commerce/erasure-replay.js';
import {
  FieldDigester,
  KyselyComplianceStore,
  verifyComplianceChains,
} from '../../../../apps/core/src/modules/compliance/index.js';
import { KyselyIdentityStore } from '../../../../apps/core/src/modules/identity/index.js';
import { KyselyOutboxStore, OutboxPurger } from '../../../../apps/core/src/modules/msg/index.js';
import { emit, jobRequest, postgresOptions, secret } from './job.js';

export interface RestoreJobRequest {
  readonly accounts: readonly string[];
  readonly documents: readonly { readonly documentId: string; readonly applicantId: string }[];
  /** Verify the compliance chains after the replay. */
  readonly verifyChains: boolean;
}

async function main(): Promise<void> {
  const request = jobRequest<RestoreJobRequest>();
  const db = await connectAs('app_core', postgresOptions(secret('app_core_db_password'), 'selfhost-restore'));
  const ids = createUuidV7Generator(systemClock);
  const log = (event: Record<string, unknown>): void => emit({ log: event });
  try {
    const runner = new CommerceRunner(db, undefined, log, { driverPermits: 1 });
    const identity = new KyselyIdentityStore(db, ids);
    const refuseConsent = {
      withdrawMarketingIn: (): Promise<number> => Promise.reject(new Error('a restore changes no consent')),
    };
    const outbox = new OutboxPurger(new KyselyOutboxStore(db, ids, refuseConsent), systemClock, log);
    for (const applicantId of request.accounts) {
      const out = await runner.http(undefined, (trx) =>
        replayErasureIn(trx, ids, applicantId, async (tx) => {
          await outbox.purgeRecipientsIn(tx, applicantId);
          return identity.eraseIn(tx, applicantId);
        }),
      );
      emit({ account: applicantId, ...out });
    }
    for (const { documentId, applicantId } of request.documents) {
      await runner.http(undefined, async (trx) => {
        await sql`SELECT vault.withdraw_art9_upload(${applicantId}::uuid, ${documentId}::uuid, ${randomUUID()}::uuid)`.execute(
          toKysely(asTxScope(trx)),
        );
      });
      emit({ document: documentId, kind: 'WITHDRAWN' });
    }
    if (request.verifyChains) {
      const digester = new FieldDigester(secret('compliance_digest_key'));
      const reports = await verifyComplianceChains(new KyselyComplianceStore(db, digester), digester);
      for (const report of reports) emit({ chain: report });
      if (!reports.every((report) => report.ok)) process.exitCode = 3;
    }
    emit({ done: true });
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'unknown failure');
  process.exitCode = 1;
});
