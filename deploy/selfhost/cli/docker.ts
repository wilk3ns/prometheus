import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SelfhostError } from './errors.js';

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** Written to the process's standard input (the container scripts travel this way: nothing is written to the Windows disk). */
  readonly input?: string;
  readonly timeoutMs?: number;
  readonly cwd?: string;
  /** Extra environment for this one call (merged over the process environment). */
  readonly env?: Readonly<Record<string, string>>;
  /** Variables removed from the child's environment (a stray variable in the founder's shell must not override the settings file). */
  readonly hideEnv?: readonly string[];
  /** Lines of the child's output are passed here as they arrive (the image build). */
  readonly onOutput?: (line: string) => void;
}

/** The one door to the Docker CLI. The CLI never builds a shell string: every call is an argument vector. */
export interface Docker {
  run(args: readonly string[], options?: RunOptions): Promise<CommandResult>;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** Binary streams in and out of one Docker call: a backup and a restore never hold a whole archive, and never write a plain one to the Windows disk. */
export interface PipeOptions {
  readonly input?: Readable;
  readonly output?: Writable;
  readonly env?: Readonly<Record<string, string>>;
  readonly hideEnv?: readonly string[];
}

export interface DockerStreams extends Docker {
  /** Resolves when the program has ended AND both streams are drained; a failing stream is an error, a failing program is its exit code. */
  pipe(args: readonly string[], options: PipeOptions): Promise<{ code: number; stderr: string }>;
}

export class DockerCli implements DockerStreams {
  run(args: readonly string[], options: RunOptions = {}): Promise<CommandResult> {
    return runCommand('docker', args, options);
  }

  pipe(args: readonly string[], options: PipeOptions): Promise<{ code: number; stderr: string }> {
    return pipeCommand('docker', args, options);
  }
}

export async function pipeCommand(
  program: string,
  args: readonly string[],
  options: PipeOptions,
): Promise<{ code: number; stderr: string }> {
  const child = spawn(program, [...args], {
    env: childEnvironment(process.env, options),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const ended = new Promise<number>((resolve) => {
    child.on('error', (error) => {
      stderr += error.message;
      resolve(127);
    });
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
  });
  if (options.input === undefined) child.stdin.end();
  if (options.output === undefined) child.stdout.resume();
  const streams: Promise<void>[] = [];
  // a program that stops reading early (it failed) breaks the pipe: its exit code is the answer
  if (options.input !== undefined)
    streams.push(
      pipeline(options.input, child.stdin).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') throw error;
      }),
    );
  if (options.output !== undefined) streams.push(pipeline(child.stdout, options.output));
  try {
    await Promise.all(streams);
  } catch (error) {
    child.kill();
    await ended;
    throw error;
  }
  return { code: await ended, stderr };
}

/**
 * The environment of a child: the inherited one, minus every name in `hideEnv` and minus any name `env` sets itself, compared WITHOUT regard to case. The Windows
 * environment is case-insensitive (the child, and Compose reading it, sees `Payments` as `PAYMENTS`), while the copy in a Node process is a plain, case-sensitive object, so
 * deleting `PAYMENTS` from it leaves a founder's `Payments` in place.
 */
export function childEnvironment(
  inherited: Readonly<Record<string, string | undefined>>,
  options: Pick<RunOptions, 'env' | 'hideEnv'>,
): Record<string, string> {
  // MSYS_NO_PATHCONV: Git Bash must not rewrite `/run/...` arguments that are container paths
  const added: Readonly<Record<string, string>> = { MSYS_NO_PATHCONV: '1', ...options.env };
  const removed = new Set([...(options.hideEnv ?? []), ...Object.keys(added)].map((n) => n.toLowerCase()));
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(inherited))
    if (value !== undefined && !removed.has(name.toLowerCase())) kept[name] = value;
  return { ...kept, ...added };
}

/** Runs one program with an argument vector. A program that is not installed is reported as exit code 127, never thrown. */
export function runCommand(
  program: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(program, [...args], {
      cwd: options.cwd,
      env: childEnvironment(process.env, options),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let pending = '';
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const lines = (chunk: string): void => {
      if (options.onOutput === undefined) return;
      pending += chunk;
      const parts = pending.split(/\r?\n/);
      pending = parts.pop() ?? '';
      for (const line of parts) options.onOutput(line);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      lines(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      lines(chunk);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: error.code === 'ENOENT' ? 127 : 1, stdout, stderr: stderr + error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (pending !== '') options.onOutput?.(pending);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

/** The two ways Docker can be unusable, in the words of the founder: not installed, or Docker Desktop not running. */
export async function assertDockerUsable(docker: Docker): Promise<void> {
  const result = await docker.run(['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 30_000 });
  if (result.code === 127)
    throw new SelfhostError(
      'DOCKER_UNAVAILABLE',
      'The docker command was not found on this computer.',
      'Install Docker Desktop, start it, wait until it says it is running, then run this command again.',
    );
  if (result.code !== 0 || result.stdout.trim() === '')
    throw new SelfhostError(
      'DOCKER_UNAVAILABLE',
      'Docker Desktop is installed but is not running.',
      'Start Docker Desktop, wait until it says it is running, then run this command again.',
    );
}

/** The command's output, or a SelfhostError-free Error that names the failed call (unexpected: a bug or a broken Docker, not the founder's mistake). */
export async function runOrThrow(
  docker: Docker,
  args: readonly string[],
  options?: RunOptions,
): Promise<string> {
  const result = await docker.run(args, options);
  if (result.code !== 0)
    throw new Error(
      `docker ${args.slice(0, 3).join(' ')} failed (exit ${String(result.code)}): ${result.stderr.trim()}`,
    );
  return result.stdout;
}
