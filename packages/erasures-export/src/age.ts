/** The export is daily: the next one is due when the newest is this old. */
export const EXPORT_DUE_HOURS = 24;
/** Above this somebody is told: `ERASURES_EXPORT_STALE` pages, `selfhost:status` warns. */
export const EXPORT_WARNING_HOURS = 36;
/** A restore that would rely on an export older than this needs a flag of its own. */
export const EXPORT_STALE_HOURS = 48;

export const hoursSince = (instant: string, now: Date): number =>
  (now.getTime() - Date.parse(instant)) / 3_600_000;

/** Why a restore may not rely on the exports newer than its backup, `newest` being the last of them; the command line asks it before any work, the replay again before it erases anything. */
export function exportRefusal(
  newest: string | undefined,
  now: Date,
): 'ERASURES_EXPORT_MISSING' | 'ERASURES_EXPORT_STALE' | undefined {
  if (newest === undefined) return 'ERASURES_EXPORT_MISSING';
  return hoursSince(newest, now) > EXPORT_STALE_HOURS ? 'ERASURES_EXPORT_STALE' : undefined;
}
