import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  exportAgeLines,
  LAST_BACKUP_FILE,
  LAST_EXPORT_FILE,
  recordInstant,
} from '../cli/backup/export-age.js';
import { parseReplay } from '../cli/backup/replay.js';
import { assertErasuresCurrent } from '../cli/backup/restore.js';
import { postRestoreChecklist } from '../cli/backup/restore-report.js';
import { SelfhostError } from '../cli/errors.js';
import { pathsFor } from '../cli/layout.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-restore-rules-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const NOW = new Date('2026-12-22T12:00:00.000Z');
const ago = (hours: number): Date => new Date(NOW.getTime() - hours * 3_600_000);
const paths = (name: string) => {
  const found = pathsFor('prometheus-selfhost', join(work, name));
  mkdirSync(found.generated, { recursive: true });
  return found;
};
const code = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof SelfhostError) return error.code;
    throw error;
  }
};

describe('[R2 ruling 7] the record of erasures has an age', () => {
  it('a restore refuses an export older than 48 h unless it is accepted by its own flag', () => {
    const run = (newest: string, accepts = {}) =>
      assertErasuresCurrent({ files: 1, newest }, ago(200).toISOString(), NOW, {
        acceptMissingErasures: false,
        ...accepts,
      });
    expect(run(ago(47).toISOString())).toBe(ago(47).toISOString());
    expect(code(() => run(ago(49).toISOString()))).toBe('RESTORE_ERASURES_STALE');
    // the flag for a MISSING file does not accept a stale one
    expect(code(() => run(ago(49).toISOString(), { acceptMissingErasures: true }))).toBe(
      'RESTORE_ERASURES_STALE',
    );
    expect(run(ago(49).toISOString(), { acceptStaleErasures: true })).toBe(ago(49).toISOString());
  });

  it('a restore with no newer file is refused unless accepted, and then knows erasures up to the backup only', () => {
    const run = (acceptMissingErasures: boolean) =>
      assertErasuresCurrent({ files: 0, newest: undefined }, ago(10).toISOString(), NOW, {
        acceptMissingErasures,
      });
    expect(code(() => run(false))).toBe('RESTORE_ERASURES_UNKNOWN');
    expect(run(true)).toBe(ago(10).toISOString());
  });

  it('status shows the age, warns above 36 h, and warns when a backup exists but nothing was ever exported', () => {
    const p = paths('age');
    expect(exportAgeLines(p, NOW).join()).not.toContain('WARNING');
    recordInstant(p, LAST_BACKUP_FILE, ago(1));
    expect(exportAgeLines(p, NOW).join()).toContain('WARNING: never exported');
    recordInstant(p, LAST_EXPORT_FILE, ago(35));
    expect(exportAgeLines(p, NOW)).toEqual(['Erasures     last exported 35 hours ago']);
    recordInstant(p, LAST_EXPORT_FILE, ago(37));
    expect(exportAgeLines(p, NOW).join()).toContain('WARNING: last exported 37 hours ago');
  });
});

describe('[R2 rulings 6, R2-M-3] what a restore tells the operator', () => {
  it('payment warnings are read from the replay as ids and codes, and only a finished replay counts', () => {
    const out = parseReplay(
      [
        'a line of the runtime that is not JSON',
        JSON.stringify({ account: 'a1', warnings: ['OPEN_REFUND'] }),
        JSON.stringify({ account: 'a2', warnings: [] }),
        JSON.stringify({ done: true }),
      ].join('\n'),
    );
    expect(out).toEqual({ done: true, warnings: [{ account: 'a1', warnings: ['OPEN_REFUND'] }] });
    expect(parseReplay(JSON.stringify({ account: 'a1', warnings: [] })).done).toBe(false);
  });

  it('the checklist names what the restore undid; a live deployment is told that nothing was started', () => {
    expect(postRestoreChecklist('rehearsal').join(' ')).toMatch(
      /Consent withdrawals.*revoked.*Secrets rotated/s,
    );
    expect(postRestoreChecklist('rehearsal').join(' ')).not.toContain('NOT started');
    expect(postRestoreChecklist('live').join(' ')).toContain('was NOT started');
  });
});
