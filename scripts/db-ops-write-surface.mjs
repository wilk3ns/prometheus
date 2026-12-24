/**
 * The write surface of the ops-api login (T8, migrations 0044 and 0045): every privilege but SELECT it holds on a table, a column or a sequence, every schema it may create in and every function it may
 * execute has an entry in `db/ops-api-write-surface.json`, and the login is a member of one role. `query(sql)` answers one statement as psql's unaligned, tuple-only text.
 */
import { readFileSync } from 'node:fs';
import { REPO_ROOT } from './env.mjs';

export const INVENTORY_FILE = `${REPO_ROOT}db/ops-api-write-surface.json`;
export const readInventory = () => JSON.parse(readFileSync(INVENTORY_FILE, 'utf8'));

const LOGIN = 'ops_api_server';
const LOGIN_ROLES = ['ops_api'];

/** Whom the login can act as: itself, PUBLIC, and every role it is a member of, whether it inherits the role or only may `SET ROLE` to it. */
const REACH_SQL = `reach AS (SELECT r.oid FROM pg_roles r WHERE pg_has_role('${LOGIN}', r.oid, 'MEMBER') UNION ALL SELECT 0::oid)`;
const OURS_SQL = `n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'`;

/** `*` is a grant on the whole relation. An object without an ACL has the default one: its owner holds everything. */
const GRANTS_SQL = `
  WITH ${REACH_SQL}, acl AS (
    SELECT n.nspname || '.' || c.relname AS object, '*' AS col, x.privilege_type, x.grantee, c.relkind = 'S' AS is_sequence
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault(CASE c.relkind WHEN 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) x
     WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND ${OURS_SQL}
    UNION ALL
    SELECT n.nspname || '.' || c.relname, t.attname, x.privilege_type, x.grantee, false
      FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(t.attacl) x
     WHERE NOT t.attisdropped AND ${OURS_SQL}
    UNION ALL
    SELECT 'schema ' || n.nspname, '*', x.privilege_type, x.grantee, false
      FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) x
     WHERE ${OURS_SQL} AND x.privilege_type = 'CREATE')
  SELECT coalesce(json_agg(DISTINCT jsonb_build_object('table', acl.object, 'privilege', acl.privilege_type, 'column', acl.col, 'is_sequence', acl.is_sequence)), '[]')
    FROM acl WHERE acl.privilege_type <> 'SELECT' AND acl.grantee IN (SELECT oid FROM reach)`;

/** A trigger function cannot be called, and the functions of an extension (pgvector, pgcrypto) are not ours. */
const FUNCTIONS_SQL = `
  WITH ${REACH_SQL}
  SELECT coalesce(json_agg(json_build_object('function', n.nspname || '.' || p.proname || '(' || replace(oidvectortypes(p.proargtypes), ', ', ',') || ')', 'body', p.prosrc)), '[]')
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE ${OURS_SQL} AND p.prorettype <> 'trigger'::regtype
     AND EXISTS (SELECT 1 FROM aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) x WHERE x.privilege_type = 'USAGE' AND x.grantee IN (SELECT oid FROM reach))
     AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.privilege_type = 'EXECUTE' AND x.grantee IN (SELECT oid FROM reach))
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`;

const ROLES_SQL = `
  SELECT coalesce(json_agg(r.rolname ORDER BY r.rolname), '[]') FROM pg_roles r WHERE r.rolname <> '${LOGIN}' AND pg_has_role('${LOGIN}', r.oid, 'MEMBER')`;

/** The triggers that judge every row before it is written; `columns` is empty when an UPDATE of any column fires it. */
const TRIGGERS_SQL = `
  SELECT coalesce(json_agg(json_build_object('table', n.nspname || '.' || c.relname, 'name', t.tgname,
           'events', array_remove(ARRAY[CASE WHEN t.tgtype & 4 > 0 THEN 'INSERT' END, CASE WHEN t.tgtype & 8 > 0 THEN 'DELETE' END, CASE WHEN t.tgtype & 16 > 0 THEN 'UPDATE' END], NULL),
           'columns', ARRAY(SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum = ANY (t.tgattr::int2[])))), '[]')
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE NOT t.tgisinternal AND t.tgenabled IN ('O', 'A') AND t.tgqual IS NULL AND t.tgtype & 3 = 3`;

const DECISIONS = ['guard', 'accepted'];
const KEYS = new Set(['table', 'sequence', 'privilege', 'columns', 'function', 'ruling', ...DECISIONS]);
const filled = (v) => typeof v === 'string' && v.trim() !== '';

/** Why the decision of an entry is not one, or `undefined`. */
function malformed(entry) {
  const made = DECISIONS.filter((d) => entry[d] !== undefined);
  if (made.length !== 1 || !filled(entry[made[0]])) return `needs exactly one of ${DECISIONS.join(', ')}`;
  if (entry.accepted !== undefined && !filled(entry.ruling)) return 'is accepted without a ruling';
  const unknown = Object.keys(entry).filter((key) => !KEYS.has(key));
  return unknown.length === 0 ? undefined : `says ${unknown.join(', ')}, which decides nothing`;
}

const CODE_TOKEN = /\/\*|--[^\n]*|[eE]'(?:\\[^]|''|[^'\\])*'|'(?:''|[^'])*'|[^]/y;
const COMMENT_TOKEN = /\/\*|\*\/|[^]/y;
/** The body of a function without its comments. PostgreSQL nests block comments, and a string literal is code: a `--` inside one starts no comment. */
export function withoutSqlComments(body) {
  let out = '';
  let depth = 0;
  for (let at = 0; at < body.length;) {
    const tokens = depth > 0 ? COMMENT_TOKEN : CODE_TOKEN;
    tokens.lastIndex = at;
    const token = tokens.exec(body)[0];
    at += token.length;
    if (token === '/*') depth += 1;
    else if (depth > 0) depth -= token === '*/' ? 1 : 0;
    else out += token.startsWith('--') ? ' ' : token;
  }
  return out;
}

/** Holds what the database grants against what the inventory decided: both directions, no duplicate, no malformed entry. `check` judges a guard. */
function compare(granted, entries, check) {
  const failures = [];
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
  }
  for (const name of byName.keys()) if (!granted.has(name)) failures.push(`${name} is not granted any more`);
  return failures;
}

const grantName = (g) => `${g.privilege} ${g.table}${g.column === '*' ? '' : `.${g.column}`}`;

/** `failures`: what must be decided or repaired, by name; empty when the database grants exactly what the inventory decided. */
export function opsWriteSurface(query, inventory) {
  const read = (sql) => JSON.parse(query(sql));
  const triggers = read(TRIGGERS_SQL);
  const judged = (guard, g) =>
    triggers.some(
      (t) =>
        t.table === g.table &&
        t.name === guard &&
        t.events.includes(g.privilege) &&
        (t.columns.length === 0 || t.columns.includes(g.column)),
    )
      ? undefined
      : `is not judged by ${guard} (no such BEFORE ... FOR EACH ROW trigger, or it does not fire for this)`;
  const granted = read(GRANTS_SQL);
  const byGrantName = (list) => new Map(list.map((g) => [grantName(g), g]));
  const grants = compare(
    byGrantName(granted.filter((g) => !g.is_sequence)),
    inventory.grants.flatMap((entry) =>
      entry.columns.map((column) => ({ name: grantName({ ...entry, column }), entry })),
    ),
    judged,
  );
  const sequences = compare(
    byGrantName(granted.filter((g) => g.is_sequence)),
    inventory.sequences.map((entry) => ({ name: `${entry.privilege} ${entry.sequence}`, entry })),
    judged, // no trigger fires for a sequence, so only `accepted` can hold
  );
  const functions = compare(
    new Map(read(FUNCTIONS_SQL).map((f) => [f.function, f])),
    inventory.functions.map((entry) => ({ name: entry.function, entry })),
    (guard, f) =>
      withoutSqlComments(f.body).includes(guard) ? undefined : `does not contain its guard ${guard}`,
  );
  const roles = read(ROLES_SQL)
    .filter((role) => !LOGIN_ROLES.includes(role))
    .map((role) => `${LOGIN} is a member of ${role}`);
  return { failures: [...grants, ...sequences, ...functions, ...roles].sort() };
}

export function assertOpsWriteSurface(query, inventory = readInventory()) {
  const { failures } = opsWriteSurface(query, inventory);
  if (failures.length > 0)
    throw new Error(
      `ops-api write surface: ${failures.length} finding(s) against db/ops-api-write-surface.json\n  ${failures.join('\n  ')}`,
    );
}
