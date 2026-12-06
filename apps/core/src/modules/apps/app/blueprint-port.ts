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
