import { SelfhostError } from '../errors.js';
import type { OpenStack } from '../stack.js';

/** The entry inside the core image that applies the exported erasures again with the application's own services (`apps/core/src/prod-restore-replay.ts`). */
export const RESTORE_REPLAY_ENTRY = 'dist-prod/prod-restore-replay.js';

/** Payment facts found while an erasure was applied again: ids and codes only. */
export interface PaymentWarning {
  readonly account: string;
  readonly warnings: readonly string[];
}

/** A person whose request for erasure is in the restored data and not in the newest export. It WILL be executed, so an operator resolves it before the restore is confirmed. */
export interface UnlistedRequest {
  readonly account: string;
  /** An export newer than the backup was read: the request was probably taken back. `false`: there was none, so nobody can tell. */
  readonly exportSeen: boolean;
}

export interface ReplayOutcome {
  /** Exports newer than the backup that were read. */
  readonly exports: number;
  readonly accounts: number;
  readonly documents: number;
  /** People who had asked for erasure and were still waiting: their request stands again, with its first date. */
  readonly requestsWaiting: number;
  readonly requestsToCheck: readonly UnlistedRequest[];
  readonly paymentWarnings: readonly PaymentWarning[];
}

/** What the entry prints: one JSON object per line, among lines of the runtime that are not. */
export function parseReplay(stdout: string): ReplayOutcome & { readonly done: boolean } {
  const lines = stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const having = (key: string): Record<string, unknown>[] =>
    lines.filter((line) => typeof line[key] === 'string');
  return {
    done: lines.some((line) => line['done'] === true),
    exports: Number(lines.find((line) => 'exports' in line)?.['exports'] ?? 0),
    accounts: having('account').length,
    documents: having('document').length,
    requestsWaiting: having('pending').filter((line) => line['requeued'] === true).length,
    requestsToCheck: having('unlisted').map((line) => ({
      account: String(line['unlisted']),
      exportSeen: line['exportSeen'] === true,
    })),
    paymentWarnings: having('account').flatMap((line) =>
      Array.isArray(line['warnings']) && line['warnings'].length > 0
        ? [{ account: String(line['account']), warnings: line['warnings'].map(String) }]
        : [],
    ),
  };
}

const UNDONE = 'The restore was undone. Keep the backup and report the lines below.';

/** The refusal of the entry, by its exit status. */
function refused(code: number, details: readonly string[]): SelfhostError {
  switch (code) {
    case 3:
      return new SelfhostError(
        'RESTORE_FAILED',
        'The compliance records of the backup do not verify.',
        UNDONE,
        details,
      );
    case 4:
      return new SelfhostError(
        'RESTORE_ERASURES_UNKNOWN',
        'The application found no export of erasures newer than this backup.',
        'The restore was undone. Point --erasures at the folder with the exports and run it again.',
        details,
      );
    case 5:
      return new SelfhostError(
        'RESTORE_ERASURES_STALE',
        'The newest export of erasures is too old.',
        'The restore was undone. Find a newer export, or add --accept-stale-erasures only if nothing was erased since.',
        details,
      );
    case 7:
      return new SelfhostError(
        'RESTORE_ERASURES_UNREADABLE',
        'An export of erasures newer than this backup cannot be read with the key of this backup.',
        'The restore was undone. If the export is of another deployment, move it out of the folder; if it is of this one, it is damaged and a person erased in it would come back.',
        details,
      );
    default:
      return new SelfhostError(
        'RESTORE_FAILED',
        'The erasures could not be applied to the restored data.',
        UNDONE,
        details,
      );
  }
}

/**
 * Applies the erasures the restored database does not know. Only the cluster administrator may say that a restore is under way (`compliance.restore_window`), through the database's own socket; everything
 * else is the application's, in its own image: it reads the exports from its folder, with standard input closed, and closes the window when the compliance records verify.
 */
export async function replayErasures(
  stack: OpenStack,
  backupCreatedAt: string,
  accepts: { readonly missing: boolean; readonly stale: boolean },
): Promise<ReplayOutcome> {
  await stack.psql(
    `INSERT INTO compliance.restore_window (backup_created_at) VALUES ('${new Date(backupCreatedAt).toISOString()}');`,
  );
  const result = await stack.tryCompose([
    'run',
    '--rm',
    '--no-deps',
    '-T',
    'core',
    'node',
    RESTORE_REPLAY_ENTRY,
    ...(accepts.missing ? ['--accept-missing-erasures'] : []),
    ...(accepts.stale ? ['--accept-stale-erasures'] : []),
  ]);
  const { done, ...outcome } = parseReplay(result.stdout);
  if (result.code !== 0 || !done)
    throw refused(
      result.code,
      [...result.stdout.split(/\r?\n/), ...result.stderr.split(/\r?\n/)]
        .filter((line) => line.includes('"refused"') || line.includes('"chain"') || !line.startsWith('{'))
        .filter(Boolean)
        .slice(-6),
    );
  return outcome;
}

/** The last word on a restore: until it is given, a live core refuses to start (`RESTORE_AWAITING_CONFIRMATION`). `false` when no restore waits for it. */
export async function confirmRestored(stack: Pick<OpenStack, 'psql'>): Promise<boolean> {
  const rows = await stack.psql(
    'UPDATE compliance.restore_window SET confirmed_at = now() WHERE replayed_at IS NOT NULL AND confirmed_at IS NULL RETURNING backup_created_at;',
  );
  return rows.length > 0;
}
