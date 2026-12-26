import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Mode, Paths } from '../layout.js';
import { timestampName } from './format.js';
import type { ReplayOutcome } from './replay.js';

export const RESTORE_REPORT = /^restore-report-.*\.json$/;

/** What a restore cannot bring forward (R2-M-3): everything done after the backup, except the erasures, which are applied again. */
export function postRestoreChecklist(mode: Mode): string[] {
  return [
    'Consent withdrawals and unsubscribes made after the backup are undone: record them again before any mail is sent.',
    'Administrators suspended and sign-in keys revoked after the backup are active again: repeat it (pnpm selfhost:admin suspend | revoke-credential).',
    'Secrets rotated or set after the backup are the old ones again: rotate or set them again, and revoke the old value at the vendor.',
    'Orders, payments, refunds and submissions after the backup are unknown here: compare with the vendor dashboard before acting.',
    ...(mode === 'live'
      ? [
          'LIVE: the application was NOT started, and it refuses to start, so nothing is sent or charged. Do the list above, then confirm it: pnpm selfhost:restore --confirm <project>, and start it with pnpm selfhost:up.',
        ]
      : []),
  ];
}

export interface RestoreReport {
  readonly restoredAt: Date;
  readonly backupCreatedAt: string;
  /** Erasures made after this instant are unknown to the restore. */
  readonly erasuresKnownUntil: string;
  readonly replayed: ReplayOutcome;
  readonly mode: Mode;
}

/** Ids, codes and instants only: the report stays on this computer. */
export function writeRestoreReport(paths: Paths, report: RestoreReport): string {
  mkdirSync(paths.generated, { recursive: true });
  const path = join(paths.generated, `restore-report-${timestampName(report.restoredAt)}.json`);
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        restoredAt: report.restoredAt.toISOString(),
        backupCreatedAt: report.backupCreatedAt,
        erasuresKnownUntil: report.erasuresKnownUntil,
        accountsErasedAgain: report.replayed.accounts,
        documentsWithdrawnAgain: report.replayed.documents,
        erasureRequestsStillWaiting: report.replayed.requestsWaiting,
        erasureRequestsToCheck: report.replayed.requestsToCheck,
        paymentWarnings: report.replayed.paymentWarnings,
        checklist: postRestoreChecklist(report.mode),
      },
      null,
      2,
    )}\n`,
  );
  return path;
}
