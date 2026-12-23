import { evaluateExperiment, type HaltDecision, type VariantHealth } from '../domain/experiment-guard.js';

export interface ExperimentHealthPort {
  runningKeys(): Promise<readonly string[]>;
  health(experimentKey: string): Promise<readonly VariantHealth[]>;
  /** RUNNING to HALTED and its one P1 ticket, in one transaction; `false` when the experiment stopped running meanwhile. */
  halt(experimentKey: string, decision: HaltDecision): Promise<boolean>;
}

/** One pass of the experiment guard, run by WF-15 after the breakers. One experiment's failure never hides another's halt; it is counted, so WF-15 retries on the next sweep. */
export class ExperimentGuard {
  constructor(
    private readonly store: ExperimentHealthPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async run(redBreakers: readonly string[]): Promise<{ readonly halted: number; readonly failed: number }> {
    let halted = 0;
    let failed = 0;
    for (const key of await this.store.runningKeys()) {
      try {
        const decision = evaluateExperiment(await this.store.health(key), redBreakers);
        if (decision !== undefined && (await this.store.halt(key, decision))) halted += 1;
      } catch (error) {
        failed += 1;
        this.log({
          event: 'EXPERIMENT_GUARD_FAILED',
          severity: 'P1',
          experimentKey: key,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    return { halted, failed };
  }
}
