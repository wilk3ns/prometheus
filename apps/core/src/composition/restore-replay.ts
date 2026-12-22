import type { ProdCoreConfig } from '@prometheus/config';
import { connectAs, type Database } from '@prometheus/db';
import type { SecretsPort } from '@prometheus/infra-ports';
import { createUuidV7Generator, systemClock, type IdGen } from '@prometheus/kernel';
import { z } from 'zod';
import { CommerceRunner, replayErasureIn } from '../modules/commerce/index.js';
import { FieldDigester, KyselyComplianceStore, verifyComplianceChains } from '../modules/compliance/index.js';
import { KyselyIdentityStore } from '../modules/identity/index.js';
import { KyselyOutboxStore, OutboxPurger } from '../modules/msg/index.js';
import { TicketIncidentSink } from '../modules/ops/index.js';
import {
  KyselyArt9WithdrawalStore,
  documentIdsOfApplicantIn,
  makeErasureDueIn,
  nameEveryObjectOfApplicantIn,
} from '../modules/vault/index.js';

/**
 * The application half of a restore (ADR-S-T8-08, R2 H-2 and M-1): every erasure made after the backup is applied again with the SAME services that applied it the first time, so checklists reopen,
 * a submitted application gets its ticket and the database queues the files. It runs in the core image against the restored database, before anything serves it.
 */
export const RestoreReplayRequest = z.strictObject({
  accounts: z.array(z.uuid()),
  documents: z.array(z.strictObject({ documentId: z.uuid(), applicantId: z.uuid() })),
});
export type RestoreReplayRequest = z.infer<typeof RestoreReplayRequest>;

export type Emit = (line: Record<string, unknown>) => void;

/** `false` when the compliance records of the restored data do not verify. */
export async function replayRestoredErasures(
  db: Database,
  ids: IdGen,
  digester: FieldDigester,
  request: RestoreReplayRequest,
  emit: Emit,
): Promise<boolean> {
  const log: Emit = (event) => emit({ log: event });
  const runner = new CommerceRunner(db, undefined, log, { driverPermits: 1 });
  const identity = new KyselyIdentityStore(db, ids);
  const refuseConsent = {
    withdrawMarketingIn: (): Promise<number> => Promise.reject(new Error('a restore changes no consent')),
  };
  const outbox = new OutboxPurger(new KyselyOutboxStore(db, ids, refuseConsent), systemClock, log);
  for (const applicantId of request.accounts) {
    const out = await runner.http(undefined, (trx) =>
      replayErasureIn(trx, ids, applicantId, async (tx) => {
        const documentIds = await documentIdsOfApplicantIn(tx, applicantId);
        await nameEveryObjectOfApplicantIn(tx, applicantId);
        await outbox.purgeRecipientsIn(tx, applicantId);
        const gone = await identity.eraseIn(tx, applicantId);
        await makeErasureDueIn(tx, documentIds);
        return gone;
      }),
    );
    emit({ account: applicantId, ...out });
  }
  const withdrawals = new KyselyArt9WithdrawalStore(db, new TicketIncidentSink(db, ids));
  for (const { documentId, applicantId } of request.documents) {
    const out = await withdrawals.withdraw({ applicantId, documentId, newConsentId: () => ids.next() });
    // the ledger says it was erased: a database that refuses to is not one to serve
    if (out.kind !== 'WITHDRAWN') throw new Error(`the withdrawal of document ${documentId} was refused`);
    emit({ document: documentId, kind: out.kind });
  }
  const reports = await verifyComplianceChains(new KyselyComplianceStore(db, digester), digester);
  for (const report of reports) emit({ chain: report });
  return reports.every((report) => report.ok);
}

/** The core's own database login and digest key; nothing else is composed: no server, no workflow engine, no vendor. */
export async function runRestoreReplay(
  config: ProdCoreConfig,
  secrets: SecretsPort,
  request: RestoreReplayRequest,
  emit: Emit,
): Promise<boolean> {
  const db = await connectAs('app_core', {
    ...config.postgres,
    password: await secrets.getSecret('app_core_db_password'),
    applicationName: 'restore-replay',
    maxConnections: 2,
  });
  try {
    const digester = new FieldDigester(await secrets.getSecret('compliance_digest_key'));
    return await replayRestoredErasures(db, createUuidV7Generator(systemClock), digester, request, emit);
  } finally {
    await db.destroy();
  }
}
