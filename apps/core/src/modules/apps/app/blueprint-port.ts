/**
 * The seam between payment (T-PAID, SWAP_DELTA rule 10: commerce) and the Blueprint Compiler (WF-02). Commerce calls
 * `start` AFTER the paying transaction committed; the implementation (`registerBlueprintWorkflow`, DBOS) starts the
 * durable workflow `blueprint:{application_id}:{attempt}` under a deterministic id, so `start` is idempotent per
 * application. A failure to start never undoes a payment: callers log it, and the WF-21 `BlueprintRestartSweep` starts
 * every application that is still `PAID_RESOLVING_REQ` more than two minutes after payment without a workflow row.
 */
export interface BlueprintResolutionPort {
  start(applicationId: string): Promise<void>;
}

/** What the durable engine knows of the WF-02 run of an application's current attempt. */
export interface BlueprintWorkflowState {
  /** DBOS status string (`PENDING`, `ENQUEUED`, `SUCCESS`, `ERROR`, `CANCELLED`, `MAX_RECOVERY_ATTEMPTS_EXCEEDED`, ...). */
  readonly status: string;
  /** When the run was created (a sweep that starts a late run makes this later than the application's `created_at`). */
  readonly createdAt: Date;
}

/** Read side of the engine the WF-21 sweep needs: liveness of one application's run, `null` = no run was ever created. */
export interface BlueprintLiveness {
  workflowState(applicationId: string): Promise<BlueprintWorkflowState | null>;
}
