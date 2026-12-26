import type { ProdCoreConfig } from '@prometheus/config';
import { connectAs, type Database } from '@prometheus/db';
import {
  exportRefusal,
  readErasuresSince,
  type ErasuresPayload,
  type ErasuresSince,
  type LedgerRow,
} from '@prometheus/erasures-export';
import type { SecretsPort } from '@prometheus/infra-ports';
import { createUuidV7Generator, systemClock, type IdGen } from '@prometheus/kernel';
import { CommerceRunner, replayErasureIn, requeueErasureRequest } from '../modules/commerce/index.js';
import {
  FieldDigester,
  KyselyComplianceStore,
  KyselyErasuresSource,
  KyselyRestoreWindow,
  seedErasedAccountIn,
  verifyComplianceChains,
  type ErasuresExportAccess,
} from '../modules/compliance/index.js';
import { KyselyIdentityStore } from '../modules/identity/index.js';
import { KyselyOutboxStore, OutboxPurger } from '../modules/msg/index.js';
import { TicketIncidentSink } from '../modules/ops/index.js';
import {
  KyselyArt9WithdrawalStore,
  applicantOfDocument,
  documentIdsOfApplicantIn,
  makeErasureDueIn,
  nameEveryObjectOfApplicantIn,
} from '../modules/vault/index.js';
import { openErasuresExport } from './erasures-export.js';

/**
 * The application half of a restore (ADR-S-T8-08, R2 H-2 and M-1, T8 P17.3): every erasure made after the backup is applied again with the SAME services that applied it the first time, so checklists
 * reopen, a submitted application gets its ticket and the database queues the files. It runs in the core image against the restored database, before anything serves it, and only while the
 * administrator's restore window is open. It can stop at any point and be run again: an account is known to the ledger exactly when it was erased here, and a document until its row has its own instant.
 */
export type Emit = (line: Record<string, unknown>) => void;

export type RestoreReplayCode = 'RESTORE_WINDOW_CLOSED' | 'ERASURES_EXPORT_MISSING' | 'ERASURES_EXPORT_STALE';

export class RestoreReplayRefused extends Error {
  override readonly name = 'RestoreReplayRefused';
  constructor(
    readonly code: RestoreReplayCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

export interface RestoreReplayDeps {
  readonly db: Database;
  readonly ids: IdGen;
  readonly digester: FieldDigester;
  readonly emit: Emit;
}

const keyOf = (row: LedgerRow): string => `${row.kind}|${row.subjectId}`;

/**
 * Applies `erasures` and closes the window; `false`, with the window still open, when the compliance records of the restored data do not verify. `exportSeen`: an export newer than the backup was read, so
 * a request it does not name was probably taken back; without one nobody can tell.
 */
export async function replayRestoredErasures(
  deps: RestoreReplayDeps,
  erasures: ErasuresPayload,
  exportSeen: boolean,
): Promise<boolean> {
  const { db, emit } = deps;
  const source = new KyselyErasuresSource(db);
  const window = new KyselyRestoreWindow(db);
  const known = new Map((await source.read()).ledger.map((row) => [keyOf(row), row.erasedAt]));
  for (const row of erasures.ledger)
    if (row.kind === 'ACCOUNT' && !known.has(keyOf(row))) await eraseAccount(deps, row);
  // after the accounts: an erased one has taken its documents with it
  for (const row of erasures.ledger)
    if (row.kind === 'ART9_DOCUMENT' && known.get(keyOf(row)) !== row.erasedAt)
      await withdrawDocument(deps, window, row);
  const waiting = new Set(erasures.pending.map((request) => request.applicantId));
  for (const { applicantId, requestedAt } of erasures.pending)
    emit({
      pending: applicantId,
      requeued: await requeueErasureRequest(db, applicantId, requestedAt),
    });
  // a request the restored data still has and the newest export does not: a person resolves it before the restore is confirmed, because the core's sweep will execute it
  for (const { applicantId } of (await source.read()).pending)
    if (!waiting.has(applicantId)) emit({ unlisted: applicantId, exportSeen });
  const reports = await verifyComplianceChains(new KyselyComplianceStore(db), deps.digester);
  for (const report of reports) emit({ chain: report });
  if (!reports.every((report) => report.ok)) return false;
  await window.replayed();
  return true;
}

async function eraseAccount({ db, ids, emit }: RestoreReplayDeps, row: LedgerRow): Promise<void> {
  const applicantId = row.subjectId;
  const log: Emit = (event) => emit({ log: event });
  const runner = new CommerceRunner(db, undefined, log, { driverPermits: 1 });
  const identity = new KyselyIdentityStore(db, ids);
  const refuseConsent = {
    withdrawMarketingIn: (): Promise<number> => Promise.reject(new Error('a restore changes no consent')),
  };
  const outbox = new OutboxPurger(new KyselyOutboxStore(db, ids, refuseConsent), systemClock, log);
  const out = await runner.http(undefined, async (trx) => {
    await seedErasedAccountIn(trx, row);
    return replayErasureIn(trx, ids, applicantId, async (tx) => {
      const documentIds = await documentIdsOfApplicantIn(tx, applicantId);
      await nameEveryObjectOfApplicantIn(tx, applicantId);
      await outbox.purgeRecipientsIn(tx, applicantId);
      const gone = await identity.eraseIn(tx, applicantId);
      await makeErasureDueIn(tx, documentIds);
      return gone;
    });
  });
  emit({ account: applicantId, ...out });
}

async function withdrawDocument(
  { db, ids, emit }: RestoreReplayDeps,
  window: KyselyRestoreWindow,
  row: LedgerRow,
): Promise<void> {
  const documentId = row.subjectId;
  const applicantId = await applicantOfDocument(db, documentId);
  if (applicantId !== undefined) {
    const withdrawals = new KyselyArt9WithdrawalStore(db, new TicketIncidentSink(db, ids));
    const out = await withdrawals.withdraw({ applicantId, documentId, newConsentId: () => ids.next() });
    // the ledger says it was erased: a database that refuses to is not one to serve
    if (out.kind !== 'WITHDRAWN') throw new Error(`the withdrawal of document ${documentId} was refused`);
  }
  await window.redateArt9(row);
  emit({ document: documentId, kind: applicantId === undefined ? 'DOCUMENT_GONE' : 'WITHDRAWN' });
}

export interface RestoreReplayOptions {
  readonly acceptMissing: boolean;
  readonly acceptStale: boolean;
}

/** The exports newer than the backup of the open window, refused by name when there is none or the last is too old. */
export async function erasuresToReplay(
  db: Database,
  access: ErasuresExportAccess,
  options: RestoreReplayOptions,
  now: Date,
): Promise<ErasuresSince> {
  const backupCreatedAt = await new KyselyRestoreWindow(db).openBackupInstant();
  if (backupCreatedAt === undefined)
    throw new RestoreReplayRefused(
      'RESTORE_WINDOW_CLOSED',
      'no restore is under way in this database: the administrator opens a restore window first',
    );
  const since = await readErasuresSince(access.store, access.passphrase, backupCreatedAt);
  const refusal = exportRefusal(since.newest, now);
  if (refusal === 'ERASURES_EXPORT_MISSING' && !options.acceptMissing)
    throw new RestoreReplayRefused(refusal, `no export is newer than the backup of ${backupCreatedAt}`);
  if (refusal === 'ERASURES_EXPORT_STALE' && !options.acceptStale)
    throw new RestoreReplayRefused(refusal, `the newest export is of ${since.newest ?? 'no date'}`);
  return since;
}

/** The core's own database login, digest key and export store; nothing else is composed: no server, no workflow engine, no vendor. `given` replaces the exports (tests only). */
export async function runRestoreReplay(
  config: ProdCoreConfig,
  secrets: SecretsPort,
  options: RestoreReplayOptions & { readonly given?: ErasuresPayload },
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
    const deps = { db, ids: createUuidV7Generator(systemClock), digester, emit };
    if (options.given !== undefined) return await replayRestoredErasures(deps, options.given, true);
    const access = await openErasuresExport(config.erasuresExport, secrets);
    const since = await erasuresToReplay(db, access, options, new Date());
    emit({ exports: since.files, newest: since.newest ?? null });
    return await replayRestoredErasures(deps, since, since.newest !== undefined);
  } finally {
    await db.destroy();
  }
}
