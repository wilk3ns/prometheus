import {
  SIGNATURE_PAGE_AFTER_DAYS,
  SIGNATURE_WARN_AFTER_DAYS,
  parseClamdVersion,
  signatureAge,
  type SignatureDatabase,
} from '@prometheus/contracts';
import type { Docker, RunOptions } from './docker.js';
import type { ComposeRow } from './up.js';

const TIMEOUT_MS = 20_000;

export type SignatureReport =
  | { readonly kind: 'database'; readonly database: SignatureDatabase }
  | { readonly kind: 'unknown'; readonly why: string };

/**
 * What the RUNNING scanner has loaded (`zVERSION` to clamd inside its own container: nothing is created or changed, and no file on the volume is trusted to say more than the engine does).
 */
export async function readSignatureDatabase(
  docker: Docker,
  head: readonly string[],
  options: RunOptions,
  rows: readonly ComposeRow[],
): Promise<SignatureReport> {
  if (rows.find((row) => row.Service === 'clamd')?.State !== 'running')
    return { kind: 'unknown', why: 'the scanner (clamd) is not running' };
  const result = await docker.run(
    [...head, 'exec', '-T', 'clamd', 'sh', '-c', "printf 'zVERSION\\0' | nc 127.0.0.1 3310"],
    { ...options, timeoutMs: TIMEOUT_MS },
  );
  if (result.code !== 0) return { kind: 'unknown', why: 'the scanner did not answer' };
  const database = parseClamdVersion(result.stdout);
  return database === undefined
    ? { kind: 'unknown', why: 'the scanner has no signature database loaded' }
    : { kind: 'database', database };
}

/** The status line: the age, and what it means past three and seven days. */
export function signatureLines(report: SignatureReport, now: Date): string[] {
  if (report.kind === 'unknown') return [`Signatures   unknown: ${report.why}`];
  const { days, level } = signatureAge(report.database.builtAt, now);
  const facts = `Signatures   database ${String(report.database.version)}, built ${report.database.builtAt.toISOString().slice(0, 10)} (${String(days)} day${days === 1 ? '' : 's'} old)`;
  if (level === 'CURRENT') return [facts];
  return [
    facts,
    level === 'PAGE'
      ? `             OLDER THAN ${String(SIGNATURE_PAGE_AFTER_DAYS)} DAYS (P1): check that this computer can reach database.clamav.net; documents are still scanned with the old database`
      : `             older than ${String(SIGNATURE_WARN_AFTER_DAYS)} days (P2): the updater has not fetched a newer database lately`,
  ];
}
