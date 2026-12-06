import type { BlueprintResolutionPort } from './blueprint-port.js';

/**
 * WF-21 restart sweep (TECH_CONSULT-10 M-3): an application that is still `PAID_RESOLVING_REQ` more than two minutes after
 * payment and has NO workflow row never had WF-02 started (the post-commit start failed, or the process died between the
 * commit and the start). Starting it again is safe: the workflow id `blueprint:{application_id}:{attempt}` is deterministic.
 */
export const BLUEPRINT_RESTART_AFTER_MS = 120_000;
export const BLUEPRINT_SWEEP_BATCH = 200;

export interface StaleResolvingStore {
  /** Ids of applications `PAID_RESOLVING_REQ` since before `olderThan`, oldest first. */
  staleResolving(olderThan: Date, limit: number): Promise<readonly string[]>;
}

export interface BlueprintSweepOutcome {
  readonly examined: number;
  readonly restarted: number;
  readonly failed: number;
}

export class BlueprintRestartSweep {
  constructor(
    private readonly store: StaleResolvingStore,
    private readonly starter: BlueprintResolutionPort & {
      hasWorkflow(applicationId: string): Promise<boolean>;
    },
    private readonly now: () => Date,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async run(): Promise<BlueprintSweepOutcome> {
    const cutoff = new Date(this.now().getTime() - BLUEPRINT_RESTART_AFTER_MS);
    const ids = await this.store.staleResolving(cutoff, BLUEPRINT_SWEEP_BATCH);
    let restarted = 0;
    let failed = 0;
    for (const id of ids) {
      try {
        if (await this.starter.hasWorkflow(id)) continue;
        await this.starter.start(id);
        restarted += 1;
        this.log({ event: 'BLUEPRINT_RESTARTED_BY_SWEEP', severity: 'P2', applicationId: id });
      } catch (error) {
        failed += 1;
        this.log({
          event: 'BLUEPRINT_RESTART_FAILED',
          severity: 'P1',
          applicationId: id,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    return { examined: ids.length, restarted, failed };
  }
}
