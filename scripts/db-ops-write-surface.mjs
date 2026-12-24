/**
 * The write surface of the ops-api login (T8, migration 0044): every INSERT, UPDATE, DELETE or TRUNCATE it holds on a table or a column, and every function it may execute, has an entry in
 * `db/ops-api-write-surface.json`. `query(sql)` answers one statement as psql's unaligned, tuple-only text.
 */
import { readFileSync } from 'node:fs';
import { REPO_ROOT } from './env.mjs';

export const INVENTORY_FILE = `${REPO_ROOT}db/ops-api-write-surface.json`;
export const readInventory = () => JSON.parse(readFileSync(INVENTORY_FILE, 'utf8'));

const LOGIN = 'ops_api_server';

/** Privileges the login holds itself, through a role it inherits, or through PUBLIC. `*` is a grant on the whole table. */
const GRANTS_SQL = `
  WITH acl AS (
    SELECT c.oid AS relid, '*' AS col, x.privilege_type, x.grantee FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
    UNION ALL
    SELECT t.attrelid, t.attname, x.privilege_type, x.grantee FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) x WHERE NOT t.attisdropped)
  SELECT coalesce(json_agg(DISTINCT jsonb_build_object('table', n.nspname || '.' || c.relname, 'privilege', acl.privilege_type, 'column', acl.col)), '[]')
    FROM acl JOIN pg_class c ON c.oid = acl.relid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND acl.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
     AND (acl.grantee = 0 OR pg_has_role('${LOGIN}', acl.grantee, 'USAGE'))`;

/** A trigger function cannot be called, and the functions of an extension (pgvector, pgcrypto) are not ours. */
const FUNCTIONS_SQL = `
  SELECT coalesce(json_agg(json_build_object('function', n.nspname || '.' || p.proname || '(' || replace(oidvectortypes(p.proargtypes), ', ', ',') || ')', 'body', p.prosrc)), '[]')
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND has_schema_privilege('${LOGIN}', n.oid, 'USAGE') AND has_function_privilege('${LOGIN}', p.oid, 'EXECUTE')
     AND p.prorettype <> 'trigger'::regtype
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`;

/** The triggers that judge every row before it is written; `columns` is empty when an UPDATE of any column fires it. */
const TRIGGERS_SQL = `
  SELECT coalesce(json_agg(json_build_object('table', n.nspname || '.' || c.relname, 'name', t.tgname,
           'events', array_remove(ARRAY[CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END], NULL),
           'columns', ARRAY(SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum = ANY (t.tgattr::int2[])))), '[]')
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE NOT t.tgisinternal AND t.tgenabled IN ('O', 'A') AND t.tgqual IS NULL AND t.tgtype & 3 = 3`;

const DECISIONS = ['guard', 'accepted', 'pending'];
const filled = (v) => typeof v === 'string' && v.trim() !== '';

/** Why the decision of an entry is not one, or `undefined`. */
function malformed(entry) {
  const made = DECISIONS.filter((d) => entry[d] !== undefined);
  if (made.length !== 1 || !filled(entry[made[0]])) return `needs exactly one of ${DECISIONS.join(', ')}`;
  if (entry.accepted !== undefined && !filled(entry.ruling)) return 'is accepted without a ruling';
  return undefined;
}

/** Holds what the database grants against what the inventory decided: both directions, no duplicate, no malformed entry. `check` judges a guard. */
function compare(granted, entries, check) {
  const failures = [];
  const pending = [];
  const byName = new Map();
  for (const { name, entry } of entries) {
    if (byName.has(name)) failures.push(`${name} has two entries`);
    byName.set(name, entry);
  }
  for (const [name, facts] of granted) {
    const entry = byName.get(name);
    if (entry === undefined) {
      failures.push(`${name} has no entry`);
      continue;
    }
    const wrong = malformed(entry) ?? (entry.guard === undefined ? undefined : check(entry.guard, facts));
    if (wrong !== undefined) failures.push(`${name} ${wrong}`);
    else if (entry.pending !== undefined) pending.push(`${name}: ${entry.pending}`);
  }
  for (const name of byName.keys()) if (!granted.has(name)) failures.push(`${name} is not granted any more`);
  return { failures, pending };
}

const grantName = (g) => `${g.privilege} ${g.table}${g.column === '*' ? '' : `.${g.column}`}`;

/** `failures`: what must be decided or repaired. `pending`: what waits for a ruling. */
export function opsWriteSurface(query, inventory) {
  const read = (sql) => JSON.parse(query(sql));
  const triggers = read(TRIGGERS_SQL);
  const grants = compare(
    new Map(read(GRANTS_SQL).map((g) => [grantName(g), g])),
    inventory.grants.flatMap((entry) =>
      entry.columns.map((column) => ({ name: grantName({ ...entry, column }), entry })),
    ),
    (guard, g) =>
      triggers.some(
        (t) =>
          t.table === g.table &&
          t.name === guard &&
          t.events.includes(g.privilege) &&
          (t.columns.length === 0 || t.columns.includes(g.column)),
      )
        ? undefined
        : `is not judged by ${guard} (no such BEFORE ... FOR EACH ROW trigger, or it does not fire for this)`,
  );
  const functions = compare(
    new Map(read(FUNCTIONS_SQL).map((f) => [f.function, f])),
    inventory.functions.map((entry) => ({ name: entry.function, entry })),
    (guard, f) => (f.body.includes(guard) ? undefined : `does not contain its guard ${guard}`),
  );
  return {
    failures: [...grants.failures, ...functions.failures].sort(),
    pending: [...grants.pending, ...functions.pending].sort(),
  };
}

export function assertOpsWriteSurface(query, inventory = readInventory()) {
  const { failures, pending } = opsWriteSurface(query, inventory);
  if (failures.length > 0)
    throw new Error(
      `ops-api write surface: ${failures.length} finding(s) against db/ops-api-write-surface.json\n  ${failures.join('\n  ')}`,
    );
  if (pending.length > 0)
    console.warn(
      `WARNING ops-api write surface: ${pending.length} entr(ies) wait for a ruling (PENDING_RULING)\n  ${pending.join('\n  ')}`,
    );
}
