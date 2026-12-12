/**
 * What WF-02 tells the rest of the platform when one lineage head leaves "unresolved" (the application is admitted or Scenario A is
 * entered): waiting timers that were polling for exactly that fact (the reward vest, CFO guard 2) are pulled forward instead of waiting out
 * their poll. Best-effort by design: a lost event only costs the poll interval, never correctness. The port is apps-owned; commerce implements it.
 */
export interface ResolutionEventsPort {
  headResolved(orderItemId: string): Promise<void>;
}
