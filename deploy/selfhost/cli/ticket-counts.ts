import type { Docker, RunOptions } from './docker.js';
import type { ComposeRow } from './up.js';

/** The entry inside the core image that reads the counts (`apps/core/src/prod-ticket-counts.ts`). */
export const TICKET_COUNTS_ENTRY = 'dist-prod/prod-ticket-counts.js';
const TIMEOUT_MS = 30_000;

export type TicketCountsReport =
  | {
      readonly kind: 'counts';
      readonly openP0: number;
      readonly openP1: number;
      readonly unsentPages: number;
    }
  | { readonly kind: 'unknown'; readonly why: string };

const unknown = (why: string): TicketCountsReport => ({ kind: 'unknown', why });

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

/** The counts of the entry's output: its last line that is such an object, or `undefined`. A wrong or partial line is never read as zero. */
export function parseTicketCounts(stdout: string): TicketCountsReport | undefined {
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    const { openP0, openP1, unsentPages } = value as Record<string, unknown>;
    if (isCount(openP0) && isCount(openP1) && isCount(unsentPages))
      return { kind: 'counts', openP0, openP1, unsentPages };
  }
  return undefined;
}

/** Reads the counts through the RUNNING core container (`compose exec`, nothing is created or changed). Every way it can fail is said in words; none is shown as zero. */
export async function readTicketCounts(
  docker: Docker,
  head: readonly string[],
  options: RunOptions,
  rows: readonly ComposeRow[],
): Promise<TicketCountsReport> {
  if (rows.find((row) => row.Service === 'core')?.State !== 'running') return unknown('core is not running');
  const result = await docker.run([...head, 'exec', '-T', 'core', 'node', TICKET_COUNTS_ENTRY], {
    ...options,
    timeoutMs: TIMEOUT_MS,
  });
  if (result.code !== 0)
    return unknown(
      result.stderr.includes('Cannot find module')
        ? 'the running images are older than this command (pnpm selfhost:up --build)'
        : 'the database did not answer',
    );
  return parseTicketCounts(result.stdout) ?? unknown('the answer could not be read');
}

/** The two status lines. `alertsOff` = `OPS_ALERTS=disabled`: nothing is sent, so every page stays owed. */
export function ticketLines(report: TicketCountsReport, alertsOff: boolean): string[] {
  if (report.kind === 'unknown') return [`Tickets      unknown: ${report.why}`];
  return [
    `Tickets      unresolved P0: ${String(report.openP0)}, P1: ${String(report.openP1)}`,
    `Pages        ${String(report.unsentPages)} not sent${alertsOff ? ' (OPS_ALERTS is disabled: nothing is sent)' : ''}`,
  ];
}
