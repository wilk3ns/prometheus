import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SelfhostError } from '../cli/errors.js';
import { acquireLock } from '../cli/lock.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-lock-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('[T8-P5c] two CLI runs cannot overlap (SELFHOST_LOCKED, exit 6)', () => {
  it('a second run while the first holds the lock is refused with a plain sentence and the next step', () => {
    const path = join(work, 'a', 'cli.lock');
    const first = acquireLock(path, 'selfhost:up', { pid: 4001, alive: () => true });
    try {
      let refusal: unknown;
      try {
        acquireLock(path, 'selfhost:down', { pid: 4002, alive: () => true });
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(SelfhostError);
      const error = refusal as SelfhostError;
      expect(error.code).toBe('SELFHOST_LOCKED');
      expect(error.status).toBe(6);
      expect(error.sentence).toContain('selfhost:up');
      expect(error.nextStep).toMatch(/Nothing was changed/);
    } finally {
      first.release();
    }
  });

  it('control: once the first run has released it, the second run gets the lock', () => {
    const path = join(work, 'b', 'cli.lock');
    acquireLock(path, 'selfhost:up', { pid: 4001, alive: () => true }).release();
    const second = acquireLock(path, 'selfhost:down', { pid: 4002, alive: () => true });
    expect(existsSync(path)).toBe(true);
    second.release();
    expect(existsSync(path)).toBe(false);
  });

  it('control: the leftover of a crashed run (its process is gone) is taken over, with a note', () => {
    const path = join(work, 'c', 'cli.lock');
    acquireLock(path, 'selfhost:up', { pid: 4001, alive: () => true });
    const notes: string[] = [];
    const taken = acquireLock(path, 'selfhost:init', {
      pid: 4002,
      alive: () => false,
      note: (line) => notes.push(line),
    });
    expect(notes[0]).toContain('no longer running');
    taken.release();
  });
});
