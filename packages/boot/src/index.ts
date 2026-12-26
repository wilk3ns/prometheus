/**
 * The boot steps every production process that holds a database login shares (core, ops-api, the wiki-curator): the database boot checks, the Valkey password join and the one-line refusal. A leaf
 * over config, db, the secrets reader and the managed-server package, so an app never copies them and never imports another app to get them.
 */
export {
  deploymentMarkerCheck,
  readDeploymentMarker,
  type BootChecks,
  type MarkerReader,
} from './marker-check.js';
export { allBootChecks, nonCoreBootChecks, restoreCheck } from './restore-check.js';
export { withValkeyPassword } from './valkey-credentials.js';
export { describeBootFailure, runEntry, EXIT_CRASHED, EXIT_REFUSED } from './entry.js';
