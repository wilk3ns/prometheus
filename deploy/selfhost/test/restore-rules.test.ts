import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportAgeLines } from '../cli/backup/export-age.js';
import { parseReplay, replayErasures } from '../cli/backup/replay.js';
import { assertErasuresCurrent } from '../cli/backup/restore.js';
import { postRestoreChecklist, writeRestoreReport } from '../cli/backup/restore-report.js';
import type { CommandResult } from '../cli/docker.js';
import { SelfhostError } from '../cli/errors.js';
import type { Paths } from '../cli/layout.js';
import type { OpenStack } from '../cli/stack.js';

const NOW = new Date('2026-12-22T12:00:00.000Z');
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const code = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof SelfhostError) return error.code;
    throw error;
  }
};

describe('[R2 ruling 7][T8 P17.3] the record of erasures has an age', () => {
  it('a restore refuses an export older than 48 h unless it is accepted by its own flag', () => {
    const run = (newest: string, accepts = {}) =>
      assertErasuresCurrent(newest, ago(200), NOW, { acceptMissingErasures: false, ...accepts });
    expect(run(ago(47))).toBe(ago(47));
    expect(code(() => run(ago(49)))).toBe('RESTORE_ERASURES_STALE');
    // the flag for a MISSING export does not accept a stale one
    expect(code(() => run(ago(49), { acceptMissingErasures: true }))).toBe('RESTORE_ERASURES_STALE');
    expect(run(ago(49), { acceptStaleErasures: true })).toBe(ago(49));
  });

  it('a restore with no newer export is refused unless accepted, and then knows erasures up to the backup only', () => {
    const run = (acceptMissingErasures: boolean) =>
      assertErasuresCurrent(undefined, ago(10), NOW, { acceptMissingErasures });
    expect(code(() => run(false))).toBe('RESTORE_ERASURES_UNKNOWN');
    expect(run(true)).toBe(ago(10));
  });

  it('status shows the age of the newest export, warns above 36 h, and warns when there is none', () => {
    const exports = (...hours: number[]) =>
      hours.map((h) => ({ name: `an-export-of-${String(h)}`, createdAt: ago(h) }));
    expect(exportAgeLines(exports(), NOW).join()).toContain('WARNING: never exported');
    expect(exportAgeLines(exports(90, 35), NOW)).toEqual(['Erasures     last exported 35 hours ago']);
    expect(exportAgeLines(exports(90, 37), NOW).join()).toContain('WARNING: last exported 37 hours ago');
  });
});

describe('[R2 rulings 6, R2-M-3] what a restore tells the operator', () => {
  const lines = (...values: unknown[]): string => values.map((value) => JSON.stringify(value)).join('\n');

  it('what was applied is read from the replay as ids and codes, and only a finished replay counts', () => {
    const out = parseReplay(
      [
        'a line of the runtime that is not JSON',
        lines(
          { exports: 2, newest: ago(1) },
          { account: 'a1', kind: 'ERASED', warnings: ['OPEN_REFUND'] },
          { account: 'a2', kind: 'ERASED', warnings: [] },
          { document: 'd1', kind: 'WITHDRAWN' },
          { pending: 'p1', requeued: true },
          { pending: 'p2', requeued: false },
          { unlisted: 'u1', exportSeen: true },
          { unlisted: 'u2', exportSeen: false },
          { chain: { ok: true } },
          { done: true },
        ),
      ].join('\n'),
    );
    expect(out).toEqual({
      done: true,
      exports: 2,
      accounts: 2,
      documents: 1,
      requestsWaiting: 1,
      requestsToCheck: [
        { account: 'u1', exportSeen: true },
        { account: 'u2', exportSeen: false },
      ],
      paymentWarnings: [{ account: 'a1', warnings: ['OPEN_REFUND'] }],
    });
    expect(parseReplay(lines({ account: 'a1', warnings: [] })).done).toBe(false);
  });

  it('[T8 P17.3] the administrator opens the window, the application replays with standard input closed, and each of its exits has its own name', async () => {
    const sql: string[] = [];
    const calls: { args: readonly string[]; input: string | undefined }[] = [];
    const stack = (answer: Partial<CommandResult>): OpenStack =>
      ({
        psql: (text: string) => (sql.push(text), Promise.resolve([])),
        tryCompose: (args: readonly string[], input?: string) => (
          calls.push({ args, input }),
          Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer })
        ),
      }) as unknown as OpenStack;
    const replay = (answer: Partial<CommandResult>, stale = false) =>
      replayErasures(stack(answer), '2026-12-20T03:00:00.000Z', { missing: false, stale });
    expect(await replay({ stdout: lines({ exports: 1 }, { done: true }) }, true)).toMatchObject({
      exports: 1,
    });
    expect(sql[0]).toContain("restore_window (backup_created_at) VALUES ('2026-12-20T03:00:00.000Z')");
    expect(calls[0]?.input).toBeUndefined();
    expect(calls[0]?.args).toEqual([
      'run',
      '--rm',
      '--no-deps',
      '-T',
      'core',
      'node',
      'dist-prod/prod-restore-replay.js',
      '--accept-stale-erasures',
    ]);
    for (const [exit, name] of [
      [1, 'RESTORE_FAILED'],
      [3, 'RESTORE_FAILED'],
      [4, 'RESTORE_ERASURES_UNKNOWN'],
      [5, 'RESTORE_ERASURES_STALE'],
      [6, 'RESTORE_FAILED'],
      [7, 'RESTORE_ERASURES_UNREADABLE'],
    ] as const)
      await expect(replay({ code: exit }), String(exit)).rejects.toMatchObject({ code: name });
    // exit 0 without the last line is not a finished replay
    await expect(replay({ stdout: lines({ exports: 1 }) })).rejects.toMatchObject({ code: 'RESTORE_FAILED' });
  });

  it('the checklist names what the restore undid; a live deployment is told that nothing was started and how to confirm', () => {
    expect(postRestoreChecklist('rehearsal', []).join(' ')).toMatch(
      /Consent withdrawals.*revoked.*Secrets rotated/s,
    );
    expect(postRestoreChecklist('rehearsal', []).join(' ')).not.toContain('NOT started');
    expect(postRestoreChecklist('live', []).join(' ')).toMatch(
      /was NOT started.*selfhost:restore --confirm/s,
    );
  });

  it('[T8 P17.3-A][ARCHITECT-P17-3-RULING Q1] every request the newest export does not list is an item of its own, to resolve before the confirmation, and the report says the same', () => {
    const unlisted = [
      { account: 'u1', exportSeen: true },
      { account: 'u2', exportSeen: false },
    ];
    const list = postRestoreChecklist('live', unlisted);
    const items = list.filter((line) => line.startsWith('RESOLVE before the restore is confirmed'));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/account u1 .*probably taken back/);
    expect(items[1]).toMatch(/account u2 .*nobody can tell/);
    // above the line that says how to confirm
    expect(list.indexOf(items[1] ?? '')).toBeLessThan(list.findIndex((line) => line.startsWith('LIVE:')));
    // CONTROL: with none there is no such item, and nothing else of the list changes
    expect(postRestoreChecklist('live', [])).toEqual(list.slice(2));

    const generated = mkdtempSync(join(tmpdir(), 'restore-rules-'));
    try {
      const path = writeRestoreReport({ generated } as Paths, {
        restoredAt: NOW,
        backupCreatedAt: ago(10),
        erasuresKnownUntil: ago(1),
        replayed: { ...parseReplay(''), requestsToCheck: unlisted },
        checklist: list,
      });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
        erasureRequestsToCheck: unlisted,
        checklist: list,
      });
    } finally {
      rmSync(generated, { recursive: true, force: true });
    }
  });
});
