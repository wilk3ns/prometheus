import type { CommandResult, Docker, RunOptions } from '../../cli/docker.js';

export interface RecordedCall {
  readonly args: readonly string[];
  readonly options: RunOptions | undefined;
}

export type Responder = (
  args: readonly string[],
  options: RunOptions | undefined,
) => Partial<CommandResult> | undefined;

/**
 * A Docker that answers from rules and records every call. A call no rule answers is exit 0 with no output, so a test names only what it needs; `calls` lets it assert what was NOT called
 * (a purge that was refused must not have run `volume rm`).
 */
export class FakeDocker implements Docker {
  readonly calls: RecordedCall[] = [];

  constructor(private readonly responders: readonly Responder[] = []) {}

  run(args: readonly string[], options?: RunOptions): Promise<CommandResult> {
    this.calls.push({ args, options });
    for (const responder of this.responders) {
      const answer = responder(args, options);
      if (answer !== undefined) return Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer });
    }
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  }

  called(...prefix: string[]): boolean {
    return this.calls.some((call) => prefix.every((word, index) => call.args[index] === word));
  }
}

/** Matches `docker <first> <second?> ...` by its leading words. */
export const when =
  (prefix: readonly string[], answer: Partial<CommandResult>): Responder =>
  (args) =>
    prefix.every((word, index) => args[index] === word) ? answer : undefined;

/** `docker info` that works (Docker is running). */
export const dockerRunning: Responder = when(['info'], { stdout: '29.10.1\n' });
