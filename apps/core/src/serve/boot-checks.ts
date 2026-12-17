import { assertDeploymentMarker, type VendorMode } from '@prometheus/config';
import { KyselyDeploymentMarker, type Database } from '@prometheus/db';

/**
 * A check that needs the database and so cannot be made by the config loader. `openCoreRuntime` and `openOpsApi` take one as a REQUIRED parameter, right after the connection is verified: a production
 * entry that drops it does not compile (R1 H-1 residual), and one that passes `noBootChecks` (dev only) is refused by the dependency rule `prod-entry-never-local`.
 */
export type BootChecks = (db: Database) => Promise<void>;

/** What a boot check reads of the database: the deployment marker. The default is `ops.deployment_marker` (migration 0034); a test passes a fixed answer. */
export type MarkerReader = (db: Database) => Promise<boolean>;

export const readDeploymentMarker: MarkerReader = (db) => new KyselyDeploymentMarker(db).rehearsalEver();

/**
 * The ONE database boot check of every production process that reads the deployment marker (core, ops-api, the curator in P6): the two-way rule of `assertDeploymentMarker`. `live` over a
 * marker that says rehearsal data ever existed is `REHEARSAL_DATA_PRESENT`; `rehearsal` over a marker that was never set is `REHEARSAL_MARKER_MISSING`. A missing marker row throws (the
 * migrations are not applied), never reads as "false".
 */
export function deploymentMarkerCheck(
  vendorMode: VendorMode,
  read: MarkerReader = readDeploymentMarker,
): BootChecks {
  return async (db) => assertDeploymentMarker(vendorMode, await read(db));
}
