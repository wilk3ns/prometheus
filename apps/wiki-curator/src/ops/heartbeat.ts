import { rmSync, writeFileSync } from 'node:fs';

/** Where the serving curator leaves its heartbeat (the image's health script reads the same path: `deploy/images/heartbeat-check.mjs`). */
export const HEARTBEAT_PATH = '/tmp/curator.heartbeat';

/**
 * The curator has no listener, so its liveness is a file: it is rewritten only after EVERY loop has completed a successful pass since the last write. A loop that hangs, or a database that is gone
 * (each pass then fails), leaves the file to age, and the health script calls the container unhealthy.
 */
export class Heartbeat<L extends string> {
  private readonly passedSinceBeat = new Set<L>();

  constructor(
    private readonly path: string,
    private readonly loops: readonly L[],
  ) {}

  /** A file left by an earlier run must not vouch for this one. */
  clear(): void {
    rmSync(this.path, { force: true });
  }

  passed(loop: L): void {
    this.passedSinceBeat.add(loop);
    if (!this.loops.every((name) => this.passedSinceBeat.has(name))) return;
    writeFileSync(this.path, `${new Date().toISOString()}\n`);
    this.passedSinceBeat.clear();
  }
}
