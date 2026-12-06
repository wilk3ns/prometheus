import type { BlueprintStarter, BlueprintWorkflowState } from '../../src/modules/apps/index.js';

/** Most recent application ids the recorder remembers (oldest dropped). */
export const RECORDING_CAPACITY = 1000;

/**
 * TEST double of `BlueprintResolutionPort` (never part of `src/`): remembers which applications a payment commit handed to
 * WF-02 and does not run the workflow. The commerce / swap / erasure ITs seed BASELINE catalogs and assert on applications
 * that are still `PAID_RESOLVING_REQ`; the WF-02 ITs open the harness with `blueprint: 'REAL'` instead.
 */
export class RecordingBlueprint implements BlueprintStarter {
  private readonly started = new Set<string>();

  start(applicationId: string): Promise<void> {
    this.started.add(applicationId);
    if (this.started.size > RECORDING_CAPACITY) {
      const oldest = this.started.values().next();
      if (oldest.done !== true) this.started.delete(oldest.value);
    }
    return Promise.resolve();
  }

  /** The WF-21 sweep asks whether WF-02 is alive: here, a payment commit that handed the application over is a run that never ends. */
  workflowState(applicationId: string): Promise<BlueprintWorkflowState | null> {
    return Promise.resolve(
      this.started.has(applicationId) ? { status: 'PENDING', createdAt: new Date() } : null,
    );
  }

  get requests(): readonly string[] {
    return [...this.started];
  }
}
