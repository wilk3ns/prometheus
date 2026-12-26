/**
 * The checks of `db.mjs verify` for migration 0046 (T8 P17.1): the record of the pages and the claims of the core's scheduled jobs belong to the core alone. The ops-api login holds nothing on them, not even
 * SELECT: some of those pages are about it. `query(sql)` answers one statement as psql's unaligned, tuple-only text.
 */
const TABLES = ['ops.ticket_page_sent', 'ops.core_job_claim'];
const TABLE_PRIVILEGES = 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER';
const COLUMN_PRIVILEGES = 'SELECT,INSERT,UPDATE,REFERENCES';

/** The roles that hold any privilege on `table`, superusers and its owner aside. */
const holders = (table) => `SELECT coalesce(string_agg(r.rolname, ',' ORDER BY r.rolname), '') FROM pg_roles r
  WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
    AND (has_table_privilege(r.oid, '${table}', '${TABLE_PRIVILEGES}') OR has_any_column_privilege(r.oid, '${table}', '${COLUMN_PRIVILEGES}'))`;

/** @type {ReadonlyArray<readonly [string, string, string]>} [what must be true, the statement, its answer] */
const FACTS = [
  ...TABLES.map((table) => [`only app_core holds a privilege on ${table}`, holders(table), 'app_core']),
  ...TABLES.map((table) => [
    `app_core neither deletes from nor truncates ${table}`,
    `SELECT has_table_privilege('app_core', '${table}', 'DELETE,TRUNCATE')`,
    'f',
  ]),
  [
    'no foreign key ties a page to its ticket (its check would wait for the ticket row)',
    `SELECT count(*) FROM pg_constraint WHERE conrelid = 'ops.ticket_page_sent'::regclass AND contype = 'f'`,
    '0',
  ],
];

export function assertT8PageRecord(query) {
  for (const [what, sql, expected] of FACTS) {
    const answer = query(sql).trim();
    if (answer !== expected) throw new Error(`0046 assertion failed: ${what} (got '${answer}')`);
  }
}
