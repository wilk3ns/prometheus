import { SelfhostError } from '../errors.js';
import type { OpenStack } from '../stack.js';
import { selectLedger, type LedgerRow } from './erasures.js';

/** The entry inside the core image that applies erasures again with the application's own services (`apps/core/src/prod-restore-replay.ts`). */
export const RESTORE_REPLAY_ENTRY = 'dist-prod/prod-restore-replay.js';
/** Its exit status when the compliance records do not verify. */
const CHAINS_BROKEN = 3;

/** Payment facts found while an erasure was applied again: ids and codes only. */
export interface PaymentWarning {
  readonly account: string;
  readonly warnings: readonly string[];
}

export interface ReplayOutcome {
  readonly accounts: number;
  readonly documents: number;
  readonly paymentWarnings: readonly PaymentWarning[];
}

const list = (ids: readonly string[]): string => ids.map((id) => `'${id}'`).join(',');

export function parseReplay(stdout: string): { done: boolean; warnings: PaymentWarning[] } {
  let done = false;
  const warnings: PaymentWarning[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    const value = JSON.parse(line) as { done?: unknown; account?: unknown; warnings?: unknown };
    if (value.done === true) done = true;
    if (typeof value.account === 'string' && Array.isArray(value.warnings) && value.warnings.length > 0)
      warnings.push({ account: value.account, warnings: value.warnings.map(String) });
  }
  return { done, warnings };
}

/**
 * Applies the erasures the restored database does not know. What only the cluster administrator may do stays here: the ledger rows of accounts go in FIRST with their original instant (the erasing
 * function then finds them and keeps them), and the row of a withdrawn document is re-dated AFTER it was applied (the withdrawal function answers "already erased" for a health document without a
 * consent record whose row exists, and would leave the files). The erasing itself, the checklist, the tickets and the queued files are the application's, in its own image.
 */
export async function replayErasures(stack: OpenStack, rows: readonly LedgerRow[]): Promise<ReplayOutcome> {
  const known = new Set((await selectLedger(stack)).map((row) => `${row.kind}|${row.subjectId}`));
  const fresh = rows.filter((row) => !known.has(`${row.kind}|${row.subjectId}`));
  const accounts = fresh.filter((row) => row.kind === 'ACCOUNT');
  const withdrawn = fresh.filter((row) => row.kind === 'ART9_DOCUMENT');
  const insert = (row: LedgerRow): string =>
    `INSERT INTO compliance.erasure_ledger (kind, subject_id, erased_at) VALUES ('${row.kind}', '${row.subjectId}', '${row.erasedAt}') ON CONFLICT DO NOTHING;`;

  // whose document each withdrawn one is, read while its row exists; an erased account takes its documents with it
  const erasedAccounts = new Set(accounts.map((row) => row.subjectId));
  const documents = (
    withdrawn.length === 0
      ? []
      : await stack.psql(
          `SELECT id, applicant_id FROM vault.document WHERE id IN (${list(withdrawn.map((r) => r.subjectId))});`,
        )
  )
    .map((line) => {
      const [documentId = '', applicantId = ''] = line.split('|');
      return { documentId, applicantId };
    })
    .filter((d) => !erasedAccounts.has(d.applicantId));
  if (accounts.length > 0) await stack.psql(accounts.map(insert).join('\n'));

  const result = await stack.tryCompose(
    ['run', '--rm', '--no-deps', '-T', 'core', 'node', RESTORE_REPLAY_ENTRY],
    JSON.stringify({ accounts: [...erasedAccounts], documents }),
  );
  const replay = parseReplay(result.stdout);
  if (result.code !== 0 || !replay.done)
    throw new SelfhostError(
      'RESTORE_FAILED',
      result.code === CHAINS_BROKEN
        ? 'The compliance records of the backup do not verify.'
        : 'The erasures could not be applied to the restored data.',
      'The restore was undone. Keep the backup and report the lines below.',
      result.stderr.split(/\r?\n/).filter(Boolean).slice(-6),
    );

  if (withdrawn.length > 0)
    await stack.psql(
      [
        'BEGIN;',
        "SET LOCAL prometheus.erasure_ledger_purge = 'on';",
        `DELETE FROM compliance.erasure_ledger WHERE kind = 'ART9_DOCUMENT' AND subject_id IN (${list(withdrawn.map((r) => r.subjectId))});`,
        ...withdrawn.map(insert),
        'COMMIT;',
      ].join('\n'),
    );
  return { accounts: accounts.length, documents: documents.length, paymentWarnings: replay.warnings };
}
