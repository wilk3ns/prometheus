import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from '../layout.js';

/**
 * When the record of erasures was last saved outside this deployment (R2 ruling 7). Nothing schedules the daily export before P17, so its age is what `status` shows and what a restore is judged by.
 */
export const EXPORT_WARNING_HOURS = 36;
/** A restore that would rely on an export older than this needs a flag of its own. */
export const EXPORT_STALE_HOURS = 48;

export const LAST_EXPORT_FILE = 'last-erasures-export.json';
export const LAST_BACKUP_FILE = 'last-backup.json';

export const hoursSince = (instant: string, now: Date): number =>
  (now.getTime() - Date.parse(instant)) / 3_600_000;

export function recordInstant(paths: Paths, file: string, at: Date): void {
  writeFileSync(join(paths.generated, file), `${JSON.stringify({ at: at.toISOString() })}\n`);
}

export function readInstant(paths: Paths, file: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(join(paths.generated, file), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const { at } = JSON.parse(text) as { at?: unknown };
  return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : undefined;
}

/** The status line: never a silent absence once the deployment has a backup that would need the record. */
export function exportAgeLines(paths: Paths, now: Date): string[] {
  const exported = readInstant(paths, LAST_EXPORT_FILE);
  const how = 'pnpm selfhost:backup --erasures-only --out <folder of your backups> --passphrase-file <file>';
  if (exported === undefined)
    return readInstant(paths, LAST_BACKUP_FILE) === undefined
      ? ['Erasures     never exported (needed once you take backups)']
      : [`Erasures     WARNING: never exported; a restore would not know who was erased since. Run ${how}`];
  const hours = Math.floor(hoursSince(exported, now));
  return hours > EXPORT_WARNING_HOURS
    ? [`Erasures     WARNING: last exported ${String(hours)} hours ago (daily is required). Run ${how}`]
    : [`Erasures     last exported ${String(hours)} hours ago`];
}
