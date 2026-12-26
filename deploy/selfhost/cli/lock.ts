import { mkdirSync, openSync, closeSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { SelfhostError } from './errors.js';

/**
 * One CLI run at a time (init, up, down, trust change the deployment; two at once could start the same containers twice or write the same secrets). The lock is a file created exclusively and
 * naming its owner's process id; a lock whose process no longer exists is a crash's leftover and is taken over, with a note. It protects against overlap on this computer, which is all there is.
 */
export interface LockOwner {
  readonly pid: number;
  readonly command: string;
  readonly since: string;
}

export type ProcessAlive = (pid: number) => boolean;

export const processAlive: ProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export interface HeldLock {
  release(): void;
}

function readOwner(path: string): LockOwner | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockOwner>;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.command === 'string' &&
      typeof parsed.since === 'string'
    )
      return { pid: parsed.pid, command: parsed.command, since: parsed.since };
  } catch {
    return undefined;
  }
  return undefined;
}

export function acquireLock(
  path: string,
  command: string,
  options: { alive?: ProcessAlive; pid?: number; now?: () => Date; note?: (line: string) => void } = {},
): HeldLock {
  const alive = options.alive ?? processAlive;
  const pid = options.pid ?? process.pid;
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const descriptor = openSync(path, 'wx');
      const owner: LockOwner = { pid, command, since: (options.now?.() ?? new Date()).toISOString() };
      writeSync(descriptor, JSON.stringify(owner));
      closeSync(descriptor);
      return { release: () => rmSync(path, { force: true }) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = readOwner(path);
      if (owner !== undefined && owner.pid !== pid && alive(owner.pid))
        throw new SelfhostError(
          'SELFHOST_LOCKED',
          `Another selfhost command ("${owner.command}", started ${owner.since}) is still running.`,
          'Wait for it to finish, then run this command again. Nothing was changed.',
        );
      // the owner is gone (a crash or a kill): its leftover is taken over
      options.note?.(
        `Took over the lock left behind by a command that is no longer running (${owner?.command ?? 'unknown'}).`,
      );
      rmSync(path, { force: true });
    }
  }
  throw new SelfhostError(
    'SELFHOST_LOCKED',
    'The lock file could not be taken.',
    `Delete ${path} if no selfhost command is running, then run this command again.`,
  );
}
