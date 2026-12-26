/**
 * `@prometheus/db/testing`: the test-only helpers of this package (integration connection options, `pg` fault
 * injection). Tests of other workspace packages import them through this subpath instead of reaching into
 * `packages/db/test` by relative path; production code under `src/` must never import it (dependency-cruiser).
 */
export { itConnection } from './it-env.js';
export {
  AdminSqlError,
  adminSql,
  adminSqlOn,
  adminCleanupTx,
  assertAdminSqlTarget,
  superuserUrl,
} from './admin-sql.js';
export * from './pg-fault-support.js';
export { ensureOriginRule, type OriginRuleSeed } from './origin-rule.js';
export { withRawLogin, withSuperuserSessions, type RawSession, type SuperuserSession } from './raw-login.js';
export { createScratchDatabase } from './scratch-db.js';
export { corePassedStepUpSql, type AssertionRow } from './step-up-sql.js';
