import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';

/**
 * Runs one external parser (`qpdf`, `mutool`, `pdfsig`) as an untrusted process: its own process group (so a SIGKILL takes every
 * child), a minimal environment (`PATH`, `HOME` and `TMPDIR` are the job directory: no SAS URL, no secret can leak into it),
 * `prlimit` resource ceilings (CPU 15 s, address space 1 GiB, file size 50 MiB, 32 processes, 64 descriptors) and a 15 s wall clock.
 */
export const LIMITS = {
  cpuSeconds: 15,
  addressSpaceBytes: 1_073_741_824,
  fileSizeBytes: 52_428_800,
  processes: 32,
  openFiles: 64,
  wallClockMs: 15_000,
} as const;

export class ToolFailure extends Error {
  override readonly name = 'ToolFailure';
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly timedOut: boolean,
  ) {
    super(message);
  }
}

export interface ToolResult {
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly exitCode: number;
}

/** Process groups ever started and not yet confirmed dead: the /proc audit at the end of a job reads this. */
const started = new Set<number>();

export function runTool(
  command: string,
  args: readonly string[],
  jobDir: string,
  options: { readonly maxStdoutBytes?: number; readonly acceptExit?: readonly number[] } = {},
): Promise<ToolResult> {
  const maxStdout = options.maxStdoutBytes ?? 64 * 1024 * 1024;
  const accept = options.acceptExit ?? [0];
  return new Promise((resolve, reject) => {
    const child = spawn(
      'prlimit',
      [
        `--cpu=${LIMITS.cpuSeconds}`,
        `--as=${LIMITS.addressSpaceBytes}`,
        `--fsize=${LIMITS.fileSizeBytes}`,
        `--nproc=${LIMITS.processes}`,
        `--nofile=${LIMITS.openFiles}`,
        '--',
        command,
        ...args,
      ],
      {
        cwd: jobDir,
        detached: true,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: jobDir, TMPDIR: jobDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const pid = child.pid;
    if (pid !== undefined) started.add(pid);
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = '';
    let timedOut = false;
    let overflow = false;
    const kill = (): void => {
      if (pid === undefined) return;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, LIMITS.wallClockMs);
    child.stdout.on('data', (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > maxStdout) {
        overflow = true;
        kill();
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 4096) err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      kill();
      reject(new ToolFailure(`${command} could not start: ${e.message}`, null, false));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      kill(); // the group, whatever the leader did
      if (pid !== undefined) started.delete(pid);
      if (timedOut) reject(new ToolFailure(`${command} timed out`, code, true));
      else if (overflow) reject(new ToolFailure(`${command} output above the cap`, code, false));
      else if (code === null || !accept.includes(code))
        reject(new ToolFailure(`${command} exited ${code}: ${err.slice(0, 200)}`, code, false));
      else resolve({ stdout: Buffer.concat(out), stderr: err, exitCode: code });
    });
  });
}

/** Any process of a group this sandbox started that is still alive after its job: an ANOMALY (the process recycles). */
export function survivors(isAlive: (pid: number) => boolean = defaultAlive): number[] {
  return [...started].filter((pid) => isAlive(pid));
}

function defaultAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** SIGKILLs every process group this sandbox started (the job deadline: nothing a hostile document spawned may outlive it). */
export function killAllGroups(kill: (pid: number) => void = defaultKill): number {
  const pids = [...started];
  for (const pid of pids) kill(pid);
  started.clear();
  return pids.length;
}

function defaultKill(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

/**
 * Any process in the container besides this one and PID 1 (the init): after a job nothing else may exist, whether it was started
 * through runTool or not (a reparented grandchild that left its process group). /proc is read directly; a host without it
 * (a developer machine) reports none.
 */
export function strayProcesses(
  self: number = process.pid,
  listProc: () => readonly string[] = () => readdirSync('/proc'),
): number[] {
  let entries: readonly string[];
  try {
    entries = listProc();
  } catch {
    return [];
  }
  return entries
    .filter((e) => /^[0-9]+$/.test(e))
    .map(Number)
    .filter((pid) => pid !== self && pid !== 1);
}
