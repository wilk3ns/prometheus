/**
 * The seam between payment (T-PAID, SWAP_DELTA rule 10: commerce) and the Blueprint Compiler (WF-02, M-B of ENG-T5).
 * Commerce calls `start` AFTER the paying transaction committed; the implementation must be idempotent per application
 * (the M-B implementation starts the DBOS workflow `blueprint:{application_id}` with a deterministic id). A failure to
 * start is never allowed to undo a payment: callers log it and the WF-21 sweep re-starts applications that are still
 * `PAID_RESOLVING_REQ`.
 */
export interface BlueprintResolutionPort {
  start(applicationId: string): Promise<void>;
}

/** M-A implementation: records the requests (the compiler itself lands in M-B, which swaps in the DBOS starter). */
export class RecordingBlueprintResolution implements BlueprintResolutionPort {
  private readonly started: string[] = [];

  start(applicationId: string): Promise<void> {
    if (!this.started.includes(applicationId)) this.started.push(applicationId);
    return Promise.resolve();
  }

  /** Application ids in the order they were handed over. */
  get requests(): readonly string[] {
    return [...this.started];
  }
}
