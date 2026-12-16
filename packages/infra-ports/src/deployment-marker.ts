/**
 * Whether this database ever held rehearsal data (A1 H-2). The marker is `ops.deployment_marker.rehearsal_ever` (migration 0034, written only by the migrate
 * one-shot, never back to false). Core, ops-api and the curator read it at boot and pass the fact to `assertNoRehearsalData` in `@prometheus/config`:
 * `VENDOR_MODE=live` over a marker that is true is `REHEARSAL_DATA_PRESENT`.
 */
export interface DeploymentMarkerPort {
  rehearsalEver(): Promise<boolean>;
}
