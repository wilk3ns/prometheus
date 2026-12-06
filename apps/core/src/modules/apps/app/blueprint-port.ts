/**
 * The seam between payment (T-PAID, SWAP_DELTA rule 10: commerce) and the Blueprint Compiler (WF-02, M-B of ENG-T5).
 * Commerce calls `start` AFTER the paying transaction committed; the implementation must be idempotent per application
 * (the M-B implementation starts the DBOS workflow `blueprint:{application_id}:{attempt}` with a deterministic id). A
 * failure to start is never allowed to undo a payment: callers log it. The WF-21 sweep that re-starts applications still
 * `PAID_RESOLVING_REQ` for more than 2 minutes without a workflow row is an M-B acceptance item and does NOT exist yet.
 */
export interface BlueprintResolutionPort {
  start(applicationId: string): Promise<void>;
}

/** Most recent application ids the recording resolver remembers; it must never reach merged master (M-B replaces it). */
export const RECORDING_CAPACITY = 1000;

/** M-A implementation: records the most recent requests (the compiler itself lands in M-B, which swaps in the DBOS starter). */
export class RecordingBlueprintResolution implements BlueprintResolutionPort {
  /** Insertion-ordered; bounded to `RECORDING_CAPACITY` (oldest dropped). */
  private readonly started = new Set<string>();

  start(applicationId: string): Promise<void> {
    this.started.add(applicationId);
    if (this.started.size > RECORDING_CAPACITY) {
      const oldest = this.started.values().next();
      if (oldest.done !== true) this.started.delete(oldest.value);
    }
    return Promise.resolve();
  }

  /** Application ids in the order they were handed over (at most `RECORDING_CAPACITY`). */
  get requests(): readonly string[] {
    return [...this.started];
  }
}
