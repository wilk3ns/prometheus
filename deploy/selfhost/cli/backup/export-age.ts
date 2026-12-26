import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXPORT_WARNING_HOURS, hoursSince } from '@prometheus/erasures-export';
import type { ErasuresExport } from '@prometheus/infra-ports';
import type { Paths } from '../layout.js';

export const LAST_BACKUP_FILE = 'last-backup.json';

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

/** The status line: the age of the newest export in the folder, which the running application writes once a day; its absence is a line too. */
export function exportAgeLines(exports: readonly ErasuresExport[], now: Date): string[] {
  const newest = exports.at(-1)?.createdAt;
  const how = 'The running application writes it daily; now: pnpm selfhost:backup --erasures-only';
  if (newest === undefined)
    return [`Erasures     WARNING: never exported; a restore would not know who was erased. ${how}`];
  const hours = Math.floor(hoursSince(newest, now));
  return hours > EXPORT_WARNING_HOURS
    ? [`Erasures     WARNING: last exported ${String(hours)} hours ago (daily is required). ${how}`]
    : [`Erasures     last exported ${String(hours)} hours ago`];
}
