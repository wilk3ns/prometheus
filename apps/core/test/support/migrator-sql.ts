import { adminSql } from '@prometheus/db/testing';

/**
 * Superuser SQL as the migrator (the role of every definer, and the only one that may insert a pre-consumed or backdated challenge row, or backdate
 * a sweep row past its guard): the statements run in ONE implicit transaction after `SET LOCAL ROLE migrator`. Returns the output of the statements
 * (the `SET` tag dropped). Since 0021 a fixture that needs state the product's own roles can no longer write goes through THIS, never around a trigger.
 */
export const asMigrator = (statements: string): string =>
  adminSql(`SET LOCAL ROLE migrator; ${statements}`).replace(/^SET\s*/, '');

const TAG =
  /^(BEGIN|COMMIT|ROLLBACK|SET|RESET|ALTER [A-Z ]+|UPDATE \d+|INSERT \d+ \d+|DELETE \d+|DROP [A-Z ]+|CREATE [A-Z ]+)$/;

/**
 * Like {@link asMigrator}, but the transaction is ALWAYS rolled back: a control that rewrites a trigger or a constraint (to show that the rest still
 * holds) leaves nothing behind, whatever its statements return. Returns the result lines of the statements (the command tags dropped).
 */
export const asMigratorRolledBack = (statements: string): string[] =>
  adminSql(`BEGIN; SET LOCAL ROLE migrator; ${statements}; ROLLBACK`)
    .split(/\r?\n/)
    .filter((line) => line !== '' && !TAG.test(line));
