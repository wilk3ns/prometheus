// Database tooling: dbmate migrations, deterministic schema dump (db/schema.sql) and Kysely codegen.
//   node scripts/db.mjs migrate   -> dbmate up, DBOS system schema, dump db/schema.sql, regenerate Kysely types
//   node scripts/db.mjs rollback  -> dbmate rollback (one step), after the rollback preflight of that migration (db-rollback-preflights.mjs)
//   node scripts/db.mjs rollback-check [--version V] -> only the preflight (of the latest applied migration, or V); exit 1 when it refuses
//   node scripts/db.mjs reset     -> drop + up; only for databases named *_it (integration tests)
//   node scripts/db.mjs reset-local -> LOCAL PROFILE ONLY: drop the dev database, flush the Valkey `wiki_blueprint:*` cache, then `migrate` (0018 needs it once: pre-T6 refund rows fail it)
//   node scripts/db.mjs dev-roles -> LOCAL PROFILE ONLY: dev passwords for dbos_sys, LOGIN roles ops_local / migrator_local (INHERIT FALSE, SET TRUE)
//   node scripts/db.mjs verify    -> on a scratch database: up -> dump A -> down (ALL) -> up -> dump B;
//                                    asserts A == B == committed db/schema.sql and Kysely types up to date
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { assertT8Campaigns } from './db-campaigns.mjs';
import { assertOpsWriteSurface } from './db-ops-write-surface.mjs';
import { assertT8P13Definers } from './db-p13-definers.mjs';
import { TERMINATE_FNS, assertT8P13bStepUp } from './db-p13b-step-up.mjs';
import { assertT8R5Fences } from './db-r5-fences.mjs';
import { assertMayRollBack0034, rollbackNotice, runPreflight } from './db-rollback-preflights.mjs';
import { assertT8PageRecord } from './db-t8-page-record.mjs';
import { assertT8RestoreWindow } from './db-t8-restore-window.mjs';
import { REPO_ROOT, adminUrl, applyLocalDefaults, required } from './env.mjs';

applyLocalDefaults();

const MIGRATIONS_DIR = `${REPO_ROOT}db/migrations`;
const SCHEMA_FILE = `${REPO_ROOT}db/schema.sql`;
const TYPES_FILE = `${REPO_ROOT}packages/db/src/generated/db.ts`;
const COMPOSE_FILE = `${REPO_ROOT}deploy/compose/compose.yaml`;
const requireFromRoot = createRequire(`${REPO_ROOT}package.json`);
/** Application schemas covered by the function-hygiene fitness checks (C1). */
const APP_SCHEMAS_SQL =
  "'wiki','econ','identity','intake','matching','commerce','compliance','apps','vault','msg','ops','tel','fb'";

/** Absolute path of a package's JS bin entry, run with the current node (no shell, path-with-spaces safe). */
function binScript(pkg, name) {
  const manifestPath = requireFromRoot.resolve(`${pkg}/package.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return join(dirname(manifestPath), manifest.bin[name]);
}

function runNodeBin(pkg, name, args, label) {
  const res = spawnSync(process.execPath, [binScript(pkg, name), ...args], { stdio: 'inherit' });
  if (res.status !== 0) throw new Error(`${label} failed (exit ${res.status})`);
}

function dbmateIn(migrationsDir, database, ...args) {
  runNodeBin(
    'dbmate',
    'dbmate',
    ['--url', adminUrl(database), '--migrations-dir', migrationsDir, '--no-dump-schema', '--wait', ...args],
    `dbmate ${args.join(' ')} (${database})`,
  );
}

function dbmate(database, ...args) {
  dbmateIn(MIGRATIONS_DIR, database, ...args);
}

/** A temp copy of the migrations strictly before `version` (dbmate has no --target; TC-21 A-1, L-7). Caller removes it. */
function migrationsBefore(version) {
  const dir = mkdtempSync(join(tmpdir(), 'prometheus-migrations-'));
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql') && n < version))
    copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  return dir;
}

/**
 * The 0033 down re-adds `commerce.order.founding_beta_applied`, and a column cannot be re-inserted in its old place: after it, the table dump lists the column last instead of where 0005 put it. Every down-versus-reference
 * comparison therefore ignores that one column line (its constraints, index and trigger are still compared); a fresh up always puts it in its original place.
 */
function withoutFoundingBetaColumn(dump) {
  return dump.replace(/^ {4}founding_beta_applied boolean DEFAULT false NOT NULL,?\n/gm, '');
}

/**
 * The docker invocation prefix of the postgres container the tooling shells into (pg_dump, psql). Default: the compose stack's `postgres` service.
 * `PG_CONTAINER=<name>` points it at a throwaway container instead (ENG-T8 P2: roles are CLUSTER-wide, so a migration that revokes a role membership
 * must be developed against its own Postgres, never the shared dev one). It must be set together with `PG_PORT`, which dbmate and the tests use.
 */
function postgresExec() {
  const container = process.env.PG_CONTAINER;
  return container === undefined || container === ''
    ? ['compose', '-f', COMPOSE_FILE, 'exec', '-T', 'postgres']
    : ['exec', '-i', container];
}

/**
 * Schema-only dump via the postgres container's own pg_dump (matches the server major version; no host
 * client required). Privileges are kept on purpose: the GRANT/REVOKE set IS the role-isolation contract.
 */
function dumpSchema(database) {
  const ddl = execFileSync(
    'docker',
    [
      ...postgresExec(),
      'pg_dump',
      '-U',
      required('PG_ADMIN_USER'),
      '--schema-only',
      '--no-owner',
      '--restrict-key=prometheusschemadump',
      // DBOS owns and versions its own system schema (scripts/dbos-migrate.mjs); it is not a dbmate artifact.
      '--exclude-schema=dbos',
      // same for the core's DBOS schema (ENG-T3 Q5): created + owned by app_core in 0003, filled by DBOS.migrate
      '--exclude-schema=dbos_core',
      // runtime monthly telemetry partitions (tel.ensure_monthly_partitions) are data lifecycle, not schema (TC-20 1.K(2))
      '--exclude-table=tel.*_p2*',
      database,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const versions = execFileSync(
    'docker',
    [
      ...postgresExec(),
      'psql',
      '-U',
      required('PG_ADMIN_USER'),
      '-d',
      database,
      '-At',
      '-c',
      'SELECT version FROM public.schema_migrations ORDER BY version',
    ],
    { encoding: 'utf8' },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const body = ddl.replace(/\r\n/g, '\n').replace(/^-- Dumped (from|by) .*\n/gm, '');
  return [
    '-- AUTO-GENERATED by `pnpm db:migrate` (scripts/db.mjs). Do not edit; diff-checked by `pnpm db:verify`.',
    '-- Cluster-wide roles (wiki_reader, wiki_writer, app_core, telemetry_writer, feedback_analyst_ro, ops_api) are created by the migrations, not by this dump.',
    body.trimEnd(),
    '',
    '-- dbmate schema_migrations',
    ...versions.map((v) => `-- ${v}`),
    '',
  ].join('\n');
}

function codegen(database, outFile) {
  runNodeBin(
    'kysely-codegen',
    'kysely-codegen',
    [
      '--dialect',
      'postgres',
      '--url',
      adminUrl(database),
      '--include-pattern',
      '(wiki|econ|identity|intake|matching|commerce|compliance|apps|vault|msg|ops|tel|fb).*',
      // runtime monthly telemetry partitions are not part of the typed schema (TC-20 1.K(2), M-06)
      '--exclude-pattern',
      'tel.(analytics_session|user_behavior_event)_p[0-9]*',
      // `date` columns stay 'YYYY-MM-DD' strings (packages/db registers the matching pg type parser), so
      // calendar dates never pick up a local-timezone shift.
      '--date-parser',
      'string',
      '--out-file',
      outFile,
      '--log-level',
      'error',
    ],
    `kysely-codegen (${database})`,
  );
}

function psql(database, sql) {
  return execFileSync(
    'docker',
    [
      ...postgresExec(),
      'psql',
      '-U',
      required('PG_ADMIN_USER'),
      '-d',
      database,
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { encoding: 'utf8' },
  ).trim();
}

function dbosMigrate(database) {
  const res = spawnSync(process.execPath, [`${REPO_ROOT}scripts/dbos-migrate.mjs`, database], {
    stdio: 'inherit',
  });
  if (res.status !== 0) throw new Error(`dbos migrate failed (${database})`);
}

/** The version (filename prefix) of the latest applied migration of `db`, or `undefined` on an empty database. */
function latestVersion(db) {
  const v = psql(db, "SELECT coalesce(max(version), '') FROM public.schema_migrations");
  return v === '' ? undefined : v;
}

/** Runs the registered preflight of `version`; throws its refusal (code + counts, no data) so no rollback starts, and prints what an allowed one drops. */
function assertRollbackAllowed(db, version) {
  const refusal = version === undefined ? undefined : runPreflight(psql, db, version);
  if (refusal !== undefined) throw new Error(`${refusal.code}: ${refusal.detail}`);
  const notice = version === undefined ? undefined : rollbackNotice(psql, db, version);
  if (notice !== undefined) console.warn(`NOTICE ${notice}`);
}

const V0034 = '2026121900034';
const OPS_API_LOGIN = 'ops_api_server';

/** Puts the 0034 role state back (idempotent): used after a scratch run that went through the 0034 down, so an aborted run never leaves the cluster with the old rights. */
function restoreOpsApiCut(db) {
  psql(
    db,
    `DO $r$ BEGIN
       IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OPS_API_LOGIN}') THEN REVOKE app_core FROM ${OPS_API_LOGIN}; END IF;
       ALTER ROLE ops_api NOINHERIT;
     END $r$`,
  );
}

/** ONE rollback step, guarded by the preflight of the migration it reverses (the only way `rollback` and `verify` go down). */
function rollbackOne(db) {
  const version = latestVersion(db);
  if (version === V0034) assertMayRollBack0034();
  assertRollbackAllowed(db, version);
  dbmate(db, 'rollback');
}

/** Number of committed dbmate migrations (verify rolls ALL of them back, not just the latest). */
function migrationCount() {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).length;
}

/** Dev password of a role from its local secret file (.secrets/<name>), refusing anything that could break out of a SQL literal. */
function devSecret(name, fallback) {
  const path = join(REPO_ROOT, '.secrets', name);
  const value = existsSync(path) ? readFileSync(path, 'utf8').trim() : fallback;
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(value))
    throw new Error(`secret ${name}: unsupported characters for a dev role password`);
  return value;
}

/**
 * ENG-T4 consult-3 Q6: human/service LOGIN roles never live in migrations. Local profile only (applyLocalDefaults has
 * already refused any other INFRA_PROFILE). Idempotent. ops_local reaches ops_admin only through an explicit
 * SET ROLE (INHERIT FALSE, SET TRUE), so the privilege boundary is exercised exactly as in production.
 */
/**
 * Roles are CLUSTER-wide: two `dev-roles` runs at once (the IT suite's migrator-role / dev-roles files next to a smoke, or two shells) failed
 * with `tuple concurrently updated` on `ALTER ROLE`. Every block takes the same transaction-level advisory lock first, so concurrent runs
 * queue instead of colliding (the lock is released at the end of the block's implicit transaction).
 *
 * ENG-T8 P2 / 0034: `ops_api_server` holds `ops_api` ONLY (INHERIT TRUE, SET FALSE); it no longer inherits `app_core`, and this command removes an old membership. Because roles are CLUSTER-wide,
 * running it (or the 0034 migration) on a shared Postgres changes the ops-api login of EVERY database on it: a database still at 0033 has an ops-api that cannot work until it is migrated.
 * Develop and test this on a throwaway Postgres (`PG_PORT` + `PG_CONTAINER`, see src/README.md).
 */
const ROLES_LOCK = 'SELECT pg_advisory_xact_lock(7240001);';

/**
 * Role-level bounds of the ops-api login (reviewer R3 M-4). They bound STUCK CODE, not a compromised login: any session can `SET` these timeouts to 0 for itself, so they are no defence against an attacker
 * (ARCHITECT-D1-L0-RULING.md; the answer to a hostile holder of L0 is the core watchdog of P13b / 0041). What they do: the app bounds its own transactions through the prelude (`SET LOCAL`, packages/db/src/tx.ts),
 * a raw connection never sends it, so a buggy or hung ops-api session that takes the L0 advisory lock (7401, 1) is still cut off by the server. Each value is the LARGEST bound a legitimate ops transaction sets for itself:
 *   statement_timeout                    10s   DEFAULT-class prelude 10 s (COMMERCE 5 s)
 *   lock_timeout                         5s    COMMERCE prelude 3 s; DEFAULT-class ops transactions set none
 *   idle_in_transaction_session_timeout  5s    every class's prelude: 5 s. A session that stops talking while holding L0 is killed by the server
 * NOT set: transaction_timeout (`connectAs*` refuses a login whose session value is not 0: factory.ts `assertNoSessionTransactionTimeout`). Production provisioning (T8 P5) applies the same three settings.
 */
const OPS_API_SERVER_TIMEOUTS_SQL = `ALTER ROLE ops_api_server SET statement_timeout = '10s';
     ALTER ROLE ops_api_server SET lock_timeout = '5s';
     ALTER ROLE ops_api_server SET idle_in_transaction_session_timeout = '5s'`;

function devRoles(db = database) {
  if ((process.env.INFRA_PROFILE ?? 'local') !== 'local')
    throw new Error('db:dev-roles is local-profile only');
  const dbosPw = devSecret('dbos_sys_db_password', 'dev_dbos_sys');
  const opsPw = devSecret('ops_local_db_password', 'dev_ops_local');
  const migratorPw = devSecret('migrator_local_db_password', 'dev_migrator_local');
  const telPw = devSecret('tel_ingest_login_db_password', 'dev_tel_ingest_login');
  const fbPw = devSecret('fb_analyst_login_db_password', 'dev_fb_analyst_login');
  const opsApiServerPw = devSecret('ops_api_server_db_password', 'dev_ops_api_server');
  psql(
    db,
    `${ROLES_LOCK}
     DO $d$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_local') THEN CREATE ROLE ops_local LOGIN; END IF;
     END $d$;
     DO $m$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migrator_local') THEN CREATE ROLE migrator_local LOGIN; END IF;
     END $m$;
     ALTER ROLE dbos_sys PASSWORD '${dbosPw}';
     ALTER ROLE ops_local PASSWORD '${opsPw}';
     ALTER ROLE migrator_local PASSWORD '${migratorPw}';
     REVOKE ops_admin FROM ops_local;
     GRANT ops_admin TO ops_local WITH INHERIT FALSE, SET TRUE;
     REVOKE migrator FROM migrator_local;
     GRANT migrator TO migrator_local WITH INHERIT FALSE, SET TRUE`,
  );
  // TC-19 F-20 / F-04: the T6 service logins. They exist only when migration 0017 has created the group roles.
  psql(
    db,
    `${ROLES_LOCK}
     DO $t$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tel_ingest_login') THEN CREATE ROLE tel_ingest_login LOGIN; END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fb_analyst_login') THEN CREATE ROLE fb_analyst_login LOGIN; END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_api_server') THEN CREATE ROLE ops_api_server LOGIN; END IF;
     END $t$;
     ALTER ROLE tel_ingest_login PASSWORD '${telPw}';
     ALTER ROLE fb_analyst_login PASSWORD '${fbPw}';
     ALTER ROLE ops_api_server PASSWORD '${opsApiServerPw}';
     REVOKE telemetry_writer FROM tel_ingest_login;
     GRANT telemetry_writer TO tel_ingest_login WITH INHERIT FALSE, SET TRUE;
     REVOKE feedback_analyst_ro FROM fb_analyst_login;
     GRANT feedback_analyst_ro TO fb_analyst_login WITH INHERIT FALSE, SET TRUE;
     REVOKE app_core FROM ops_api_server;
     REVOKE ops_api FROM ops_api_server;
     REVOKE ops_admin FROM ops_api_server;
     GRANT ops_api TO ops_api_server WITH INHERIT TRUE, SET FALSE;
     ${OPS_API_SERVER_TIMEOUTS_SQL}`,
  );
  // M-C2a (architect M-C1 C1 section 3): the interim refund-approval login is retired. ops_api_server is the only ops-api login and never holds
  // ops_admin; every ops_admin capability the ops-api needs is a migrator-owned api_* wrapper that asserts the step-up in the transaction.
  psql(
    db,
    `${ROLES_LOCK}
     DO $r$ BEGIN
       IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_api_login') THEN
         REVOKE app_core FROM ops_api_login;
         REVOKE ops_api FROM ops_api_login;
         REVOKE ops_admin FROM ops_api_login;
         DROP ROLE ops_api_login;
       END IF;
     END $r$`,
  );
  console.log(
    'db:dev-roles OK -> dbos_sys password set; ops_local, migrator_local, tel_ingest_login, fb_analyst_login and ops_api_server (the ops-api process) ready',
  );
}

const T6_GROUP_ROLES = ['telemetry_writer', 'feedback_analyst_ro', 'ops_api'];
const RUNTIME_ROLES = [
  'app_core',
  'wiki_writer',
  'wiki_reader',
  'ops_admin',
  'ops_api',
  'telemetry_writer',
  'feedback_analyst_ro',
];

/** md5 of the two function bodies 0017 re-writes and its down restores (TC-20 1.K(3)(j)). */
const FUNCTION_HASH_SQL = `SELECT string_agg(p.oid::regprocedure::text || ':' || md5(pg_get_functiondef(p.oid)), ',' ORDER BY p.oid::regprocedure::text)
  FROM pg_proc p WHERE p.oid IN ('commerce.credit_before_insert_guard()'::regprocedure, 'identity.snapshot_quota_tombstone_before_delete()'::regprocedure)`;

/** ACL entries held by the three T6 group roles on relations, schemas, functions and columns (must be 0 after a full down). */
const RESIDUAL_ACL_SQL = `SELECT count(*) FROM (
  SELECT (aclexplode(relacl)).grantee g FROM pg_class WHERE relacl IS NOT NULL
  UNION ALL SELECT (aclexplode(nspacl)).grantee FROM pg_namespace WHERE nspacl IS NOT NULL
  UNION ALL SELECT (aclexplode(proacl)).grantee FROM pg_proc WHERE proacl IS NOT NULL
  UNION ALL SELECT (aclexplode(attacl)).grantee FROM pg_attribute WHERE attacl IS NOT NULL) a
  WHERE g IN (SELECT oid FROM pg_roles WHERE rolname IN (${T6_GROUP_ROLES.map((r) => `'${r}'`).join(',')}))`;

/** Role-isolation assertions of migration 0017 (TC-19 1.K(3) a-g, TC-20 1.K(3)(k)); each failure fails db:verify. */
function assertT6Roles(db) {
  const fail = (msg) => {
    throw new Error(`0017 role assertion failed: ${msg}`);
  };
  const names = T6_GROUP_ROLES.map((r) => `'${r}'`).join(',');
  const bad = psql(
    db,
    `SELECT count(*) FROM pg_roles WHERE rolname IN (${names}) AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)`,
  );
  const have = psql(db, `SELECT count(*) FROM pg_roles WHERE rolname IN (${names})`);
  if (bad !== '0' || have !== '3')
    fail('(a) the 3 group roles must exist as NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS');
  for (const role of RUNTIME_ROLES) {
    for (const t of ['ops.admin_credential', 'ops.admin_credential_counter']) {
      if (psql(db, `SELECT has_table_privilege('${role}', '${t}', 'INSERT,UPDATE,DELETE,TRUNCATE')`) !== 'f')
        fail(`(b) ${role} can write ${t}`);
    }
    for (const f of [
      'ops.enroll_admin_credential(uuid,uuid,bytea,bytea,bytea,text[],bigint)',
      'ops.revoke_admin_credential(bytea)',
    ]) {
      if (psql(db, `SELECT has_function_privilege('${role}', to_regprocedure('${f}'), 'EXECUTE')`) !== 'f')
        fail(`(c) ${role} can EXECUTE ${f}`);
    }
  }
  for (const t of ['ops.admin_session', 'ops.admin_webauthn_challenge', 'ops.admin_audit_log']) {
    if (
      psql(db, `SELECT has_any_column_privilege('app_core', '${t}', 'SELECT,INSERT,UPDATE,REFERENCES')`) !==
      'f'
    )
      fail(`(d) app_core holds a privilege on ${t}`);
  }
  const rawReaders = psql(
    db,
    `SELECT string_agg(r.rolname || ':' || t, ',') FROM pg_roles r CROSS JOIN (VALUES ('tel.analytics_session'),('tel.user_behavior_event')) v(t)
      WHERE r.rolname <> 'migrator' AND r.rolname !~ '^pg_' AND NOT r.rolsuper AND has_table_privilege(r.oid, v.t, 'SELECT')`,
  );
  if (rawReaders !== '') fail(`(e) raw telemetry readable by ${rawReaders}`);
  const mvs = psql(
    db,
    `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_roles o ON o.oid = c.relowner
      WHERE n.nspname = 'tel' AND c.relkind = 'm' AND o.rolname = 'migrator'
        AND EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisunique AND i.indexprs IS NULL AND i.indpred IS NULL)`,
  );
  const mvTotal = psql(
    db,
    "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'tel' AND c.relkind = 'm'",
  );
  if (mvs !== '4' || mvTotal !== '4')
    fail(`(f) expected 4 tel.mv_* owned by migrator with a plain unique index (got ${mvs}/${mvTotal})`);
  const members = psql(
    db,
    `SELECT string_agg(m.rolname || '->' || g.rolname || ' inherit=' || am.inherit_option, ',')
       FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
      WHERE NOT m.rolsuper AND (g.rolname IN ('migrator','telemetry_writer','feedback_analyst_ro')
         OR (g.rolname = 'ops_admin' AND am.inherit_option)
         OR (g.rolname = 'ops_api' AND m.rolname = 'app_core'))`,
  );
  if (members !== '' && members !== null) {
    // only LOGIN roles named in TC-19 may be members, never with INHERIT
    const unexpected = members
      .split(',')
      .filter(
        (e) =>
          !/^(migrator_local->migrator|tel_ingest_login->telemetry_writer|fb_analyst_login->feedback_analyst_ro) inherit=false$/.test(
            e,
          ),
      );
    if (unexpected.length > 0) fail(`(g) unexpected membership ${unexpected.join(',')}`);
  }
  const external = psql(
    db,
    `SELECT count(*) FROM pg_depend d
       JOIN pg_class rc ON d.refclassid = 'pg_class'::regclass AND d.refobjid = rc.oid
       JOIN pg_namespace rn ON rn.oid = rc.relnamespace AND rn.nspname IN ('ops','msg','tel','fb')
       LEFT JOIN pg_class dc ON d.classid = 'pg_class'::regclass AND d.objid = dc.oid
       LEFT JOIN pg_proc dp ON d.classid = 'pg_proc'::regclass AND d.objid = dp.oid
       LEFT JOIN pg_constraint dk ON d.classid = 'pg_constraint'::regclass AND d.objid = dk.oid
       LEFT JOIN pg_class dkc ON dkc.oid = dk.conrelid
       JOIN pg_namespace dn ON dn.oid = coalesce(dc.relnamespace, dp.pronamespace, dkc.relnamespace)
      WHERE dn.nspname = 'public' OR dn.nspname LIKE 'dbos%'`,
  );
  if (external !== '0') fail(`(k) ${external} public/dbos object(s) depend on ops|msg|tel|fb`);
}

/** The four underlying ops_admin functions the api_* wrappers delegate to (and which ops_api must never reach directly). */
const WRAPPED = [
  [
    'identity.api_correct_applicant_profile(uuid,char,uuid,date,char,char,text,char,text)',
    'identity.ops_correct_applicant_profile(uuid,date,char,char,timestamptz,char)',
  ],
  ['compliance.api_redact_order_pii(uuid,char,uuid,text)', 'compliance.redact_order_pii(uuid,text)'],
  ['commerce.api_enqueue_mail(uuid,char,uuid,text)', 'commerce.ops_enqueue_mail(uuid,text)'],
  [
    'commerce.api_resolve_obligation(uuid,char,uuid,text,timestamptz,integer,text,text,text,text,boolean)',
    'commerce.ops_lock_applicant_for_obligation(uuid)',
  ],
];

/** Assertions of migration 0020 (architect M-C1 C1 section 3 (j), (k)); each failure fails db:verify. */
function assertStepUpWrappers(db) {
  const fail = (msg) => {
    throw new Error(`0020 assertion failed: ${msg}`);
  };
  const can = (role, fn) =>
    psql(db, `SELECT has_function_privilege('${role}', to_regprocedure('${fn}'), 'EXECUTE')`);
  // (j) ops_api EXECUTE on each api_*; false on the underlying functions; only the migrator EXECUTE on assert_step_up_in_tx
  for (const [wrapper, underlying] of WRAPPED) {
    if (can('ops_api', wrapper) !== 't') fail(`(j) ops_api cannot EXECUTE ${wrapper}`);
    if (can('ops_api', underlying) !== 'f') fail(`(j) ops_api can EXECUTE ${underlying}`);
    if (can('ops_api_server', underlying) !== 'f') fail(`(j) ops_api_server can EXECUTE ${underlying}`);
  }
  for (const f of [
    'identity.ops_correct_applicant_profile(uuid,date,char,char,timestamptz,char)',
    'compliance.redact_order_pii(uuid,text)',
    'commerce.ops_enqueue_mail(uuid,text)',
  ])
    if (can('ops_api', f) !== 'f') fail(`(j) ops_api can EXECUTE ${f}`);
  const assertFn = 'ops.assert_step_up_in_tx(uuid,char,text)';
  const holders = psql(
    db,
    `SELECT string_agg(r.rolname, ',') FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
        AND has_function_privilege(r.oid, to_regprocedure('${assertFn}'), 'EXECUTE')`,
  );
  if (holders !== '' && holders !== null) fail(`(j) ${holders} can EXECUTE ${assertFn}`);
  if (can('migrator', assertFn) !== 't') fail(`(j) the migrator cannot EXECUTE ${assertFn}`);
  if (
    psql(db, "SELECT to_regprocedure('commerce.approve_refund_request_cli(uuid,text,text)') IS NULL") !== 't'
  )
    fail('commerce.approve_refund_request_cli still exists');
  // (k) no LOGIN role except ops_local is a member of ops_admin (a superuser reaches everything anyway; `ops_it_login` is the settlement IT's own
  // throwaway login, created and dropped by that test and never part of a deployment)
  const logins = psql(
    db,
    `SELECT string_agg(m.rolname, ',') FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
      WHERE g.rolname = 'ops_admin' AND m.rolcanlogin AND NOT m.rolsuper AND m.rolname NOT IN ('ops_local', 'ops_it_login')`,
  );
  if (logins !== '' && logins !== null) fail(`(k) LOGIN role(s) ${logins} are members of ops_admin`);
}

/** Assertions of migration 0021 (architect M-C2 C2 section 7 (l)-(o) and the probe failing controls); each failure fails db:verify. */
/** T6 M-C2b / 0022: the crawler tables hold no DELETE for anyone, the breaker clear exists only in its step-up form and is callable by ops_api alone. */
function assertMc2bCrawlerAdmin(db) {
  const fail = (msg) => {
    throw new Error(`0022 assertion failed: ${msg}`);
  };
  const deleters = psql(
    db,
    `SELECT string_agg(r.rolname || ':' || c.relname, ',') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN (SELECT oid, rolname FROM pg_roles WHERE rolname IN ('wiki_writer', 'wiki_reader', 'app_core', 'ops_api', 'ops_api_server')) r
      WHERE n.nspname = 'wiki' AND c.relname = 'crawl_run'
        AND (has_table_privilege(r.oid, c.oid, 'DELETE') OR has_table_privilege(r.oid, c.oid, 'TRUNCATE'))`,
  );
  if (deleters !== '' && deleters !== null) fail(`wiki.crawl_run grants DELETE/TRUNCATE to ${deleters}`);
  const wikiWriteOnRun = psql(
    db,
    "SELECT has_table_privilege('ops_api_server', 'wiki.crawl_run', 'SELECT') AND NOT has_any_column_privilege('ops_api_server', 'wiki.crawl_run', 'INSERT,UPDATE')",
  );
  if (wikiWriteOnRun !== 't') fail('ops_api_server must read wiki.crawl_run and never write it');
  if (psql(db, "SELECT to_regprocedure('econ.clear_breaker(text,uuid)') IS NULL") !== 't')
    fail('the 0017 clear_breaker (no step-up) still exists');
  if (
    psql(
      db,
      "SELECT has_function_privilege('ops_api_server', 'econ.clear_breaker(text,text,uuid,bpchar)', 'EXECUTE') AND NOT has_function_privilege('wiki_writer', 'econ.clear_breaker(text,text,uuid,bpchar)', 'EXECUTE') AND NOT has_function_privilege('public', 'econ.clear_breaker(text,text,uuid,bpchar)', 'EXECUTE')",
    ) !== 't'
  )
    fail('econ.clear_breaker(text,text,uuid,char) must be EXECUTE for ops_api only');
  if (
    psql(
      db,
      "SELECT has_function_privilege('wiki_writer', 'econ.wiki_spend_gate()', 'EXECUTE') AND NOT has_function_privilege('public', 'econ.wiki_spend_gate()', 'EXECUTE') AND NOT has_function_privilege('ops_api_server', 'econ.wiki_spend_gate()', 'EXECUTE')",
    ) !== 't'
  )
    fail('econ.wiki_spend_gate() must be EXECUTE for wiki_writer only');
  if (psql(db, "SELECT to_regclass('econ.ix_call_budget_created_at') IS NOT NULL") !== 't')
    fail('econ.ix_call_budget_created_at is missing');
  if (
    psql(
      db,
      "SELECT count(*) FROM pg_trigger WHERE tgrelid = 'wiki.crawl_run'::regclass AND tgname = 'trg_crawl_run_guard' AND NOT tgisinternal",
    ) !== '1'
  )
    fail('wiki.crawl_run has no state-machine guard trigger');
}

/** T6 M-C3 / 0023: the assertion verdict is append-only for everyone, only a non-ops-api login may write it, and the auditor's reads are exactly the evidence and the key columns. */
function assertMc3AssertionVerdict(db) {
  const fail = (msg) => {
    throw new Error(`0023 assertion failed: ${msg}`);
  };
  const mutators = psql(
    db,
    `SELECT string_agg(r.rolname, ',') FROM pg_roles r
      WHERE r.rolname IN ('app_core', 'wiki_writer', 'ops_api', 'ops_api_server', 'telemetry_writer')
        AND (has_table_privilege(r.oid, 'ops.webauthn_assertion_verdict', 'UPDATE') OR has_table_privilege(r.oid, 'ops.webauthn_assertion_verdict', 'DELETE')
             OR has_table_privilege(r.oid, 'ops.webauthn_assertion_verdict', 'TRUNCATE'))`,
  );
  if (mutators !== '' && mutators !== null)
    fail(`${mutators} can UPDATE / DELETE / TRUNCATE ops.webauthn_assertion_verdict`);
  // M-1: the insert guard also keys on session_user, but a login that can SET ROLE to app_core / ops_api is a second identity the ops-api must never have
  const setters = psql(
    db,
    `SELECT string_agg(m.rolname || '->' || g.rolname, ',')
       FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
      WHERE g.rolname IN ('app_core', 'ops_api') AND am.set_option AND m.rolcanlogin AND NOT m.rolsuper
        AND (m.rolname = 'ops_api_server' OR pg_has_role(m.oid, 'ops_api', 'MEMBER'))`,
  );
  if (setters !== '' && setters !== null)
    fail(`an ops-api login holds SET on a role it inherits: ${setters}`);
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_trigger WHERE tgrelid = 'ops.webauthn_assertion_verdict'::regclass AND NOT tgisinternal
          AND tgname IN ('trg_awv_insert_guard', 'trg_awv_no_mut', 'trg_awv_no_trunc')`,
    ) !== '3'
  )
    fail('ops.webauthn_assertion_verdict is missing one of its three guard triggers');
  if (
    psql(
      db,
      `SELECT has_table_privilege('app_core', 'ops.webauthn_assertion_verdict', 'INSERT') AND has_table_privilege('app_core', 'ops.admin_webauthn_assertion', 'SELECT')
          AND has_column_privilege('app_core', 'ops.admin_credential', 'public_key_cose', 'SELECT')
          AND NOT has_table_privilege('app_core', 'ops.admin_credential', 'SELECT')
          AND NOT has_any_column_privilege('app_core', 'ops.admin_credential', 'INSERT,UPDATE')`,
    ) !== 't'
  )
    fail('app_core must read the stored assertions and the credential key columns only, and INSERT verdicts');
  if (
    psql(db, "SELECT has_table_privilege('wiki_writer', 'ops.webauthn_assertion_verdict', 'INSERT')") !== 'f'
  )
    fail('wiki_writer can write ops.webauthn_assertion_verdict');
}

/** T6 M-C3 / 0024: the document override is a step-up definer ops_api alone may call, and a staff message cannot be written outside a takeover. */
function assertMc3ManualResolution(db) {
  const fail = (msg) => {
    throw new Error(`0024 assertion failed: ${msg}`);
  };
  if (
    psql(
      db,
      `SELECT p.prosecdef AND pg_get_userbyid(p.proowner) = 'migrator' AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
              AND has_function_privilege('ops_api', p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
              AND NOT has_function_privilege('wiki_writer', p.oid, 'EXECUTE') AND NOT has_function_privilege('telemetry_writer', p.oid, 'EXECUTE')
         FROM pg_proc p WHERE p.oid = 'vault.api_override_document(uuid, char, uuid, text, text)'::regprocedure`,
    ) !== 't'
  )
    fail(
      'vault.api_override_document must be a migrator-owned definer with a pinned search_path, EXECUTE for ops_api only',
    );
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_trigger WHERE tgrelid = 'msg.conversation_message'::regclass AND tgname = 'trg_human_message_guard' AND NOT tgisinternal`,
    ) !== '1'
  )
    fail('msg.conversation_message has no human-message guard trigger');
  if (
    psql(
      db,
      "SELECT has_function_privilege('public', 'msg.guard_human_message()'::regprocedure, 'EXECUTE')",
    ) !== 'f'
  )
    fail('msg.guard_human_message() is executable by PUBLIC');
  if (
    psql(
      db,
      `SELECT p.prosecdef AND pg_get_userbyid(p.proowner) = 'migrator' AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
              AND has_function_privilege('ops_api', p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
              AND NOT has_function_privilege('wiki_writer', p.oid, 'EXECUTE') AND NOT has_function_privilege('telemetry_writer', p.oid, 'EXECUTE')
         FROM pg_proc p WHERE p.oid = 'commerce.api_mint_promo(uuid, char, text, text, text, bigint, text)'::regprocedure`,
    ) !== 't'
  )
    fail(
      'commerce.api_mint_promo must be a migrator-owned definer with a pinned search_path, EXECUTE for ops_api only',
    );
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_trigger WHERE tgrelid = 'commerce.promo_code'::regclass AND NOT tgisinternal
          AND tgname IN ('trg_promo_code_insert_guard', 'trg_promo_code_rewrite_guard')`,
    ) !== '2'
  )
    fail('commerce.promo_code is missing its insert or rewrite guard trigger');
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_attribute WHERE attrelid = 'commerce.settlement_obligation'::regclass AND attname = 'swap_unlocked_at' AND NOT attisdropped`,
    ) !== '1'
  )
    fail('commerce.settlement_obligation.swap_unlocked_at is missing');
}

/** T7 M-0.1 / 0025: the role ceilings have ONE SQL statement, the staff-refund and payout guards exist, and the creator column is writable by app_core alone. */
function assertT7Deltas(db) {
  const fail = (msg) => {
    throw new Error(`0025 assertion failed: ${msg}`);
  };
  if (
    psql(
      db,
      `SELECT commerce.manual_refund_self_approve_ceiling('OPS_MANAGER') || ',' || commerce.manual_refund_self_approve_ceiling('SUPER_ADMIN') || ',' || commerce.manual_refund_self_approve_ceiling('FINANCE_ANALYST')`,
    ) !== '15000,50000,0'
  )
    fail('the self-approval ceilings are not 15000 / 50000 / 0');
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('trg_rar_manual_refund_order_cap', 'trg_so_manual_refund_reason', 'trg_cac_payout_guard_tier', 'trg_cac_payout_guard_update')`,
    ) !== '4'
  )
    fail('a staff-refund or payout guard trigger is missing');
  // R1: app_core may UPDATE the payout STATUS only (the amount and the order are immutable at the grant as well as in the trigger)
  if (
    psql(
      db,
      `SELECT has_column_privilege('app_core', 'commerce.cac_payout', 'status', 'UPDATE')
          AND NOT has_column_privilege('app_core', 'commerce.cac_payout', 'amount_eur_cents', 'UPDATE')
          AND NOT has_column_privilege('app_core', 'commerce.cac_payout', 'referee_order_id', 'UPDATE')`,
    ) !== 't'
  )
    fail('app_core must hold UPDATE on commerce.cac_payout.status alone');
  if (
    psql(
      db,
      `SELECT NOT has_function_privilege('public', 'commerce.manual_refund_self_approve_ceiling(text)'::regprocedure, 'EXECUTE')
          AND has_column_privilege('app_core', 'commerce.refund_approval_request', 'created_by_admin_id', 'INSERT')
          AND NOT has_column_privilege('app_core', 'commerce.refund_approval_request', 'created_by_admin_id', 'UPDATE')`,
    ) !== 't'
  )
    fail('created_by_admin_id must be INSERT-only for app_core and the ceiling function closed to PUBLIC');
}

/** T7 M-Q / 0029: the purchase holds are unique per applicant and programme, released by their two triggers, written (never edited) by app_core, and the cap's event index exists. */
function assertT7Holds(db) {
  const fail = (msg) => {
    throw new Error(`0029 assertion failed: ${msg}`);
  };
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce' AND indexname IN ('uq_order_hold_applicant_program', 'idx_stripe_event_failed_by_intent')`,
    ) !== '2'
  )
    fail('the hold unique index or the failed-confirmation index is missing');
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('trg_order_hold_release_order', 'trg_order_hold_release_item')`,
    ) !== '2'
  )
    fail('a hold release trigger is missing');
  if (
    psql(
      db,
      `SELECT has_table_privilege('app_core', 'commerce.order_hold', 'INSERT')
          AND has_table_privilege('app_core', 'commerce.order_hold', 'SELECT')
          AND NOT has_table_privilege('app_core', 'commerce.order_hold', 'UPDATE')
          AND NOT has_table_privilege('app_core', 'commerce.order_hold', 'DELETE')
          AND NOT has_function_privilege('public', 'commerce.order_hold_release_order()'::regprocedure, 'EXECUTE')
          AND NOT has_function_privilege('public', 'commerce.order_hold_release_item()'::regprocedure, 'EXECUTE')`,
    ) !== 't'
  )
    fail(
      'app_core may only SELECT and INSERT order_hold (the triggers release); the release functions are closed to PUBLIC',
    );
}

/** T7 M-R / 0031: the "being confirmed" queue of unknown PaymentIntent creates exists, keyed by order, and the core may write it. */
function assertT7IntentConfirmation(db) {
  const fail = (msg) => {
    throw new Error(`0031 assertion failed: ${msg}`);
  };
  if (
    psql(
      db,
      `SELECT count(*) FROM information_schema.columns WHERE table_schema = 'commerce' AND table_name = 'intent_confirmation' AND column_name IN ('order_id', 'attempts', 'first_unknown_at', 'next_try_at')`,
    ) !== '4'
  )
    fail('commerce.intent_confirmation lacks its columns');
  if (
    psql(
      db,
      `SELECT has_table_privilege('app_core', 'commerce.intent_confirmation', 'SELECT,INSERT,UPDATE,DELETE')`,
    ) !== 't'
  )
    fail('app_core cannot read and write commerce.intent_confirmation');
}

/**
 * T8 P2 / 0034: the ops-api login holds `ops_api` and nothing of `app_core` (asserted on the post-condition, `pg_has_role`, not on the statement), the e-mail HMAC and the other secret columns
 * are unreadable, the lock and release definers exist, pin their search_path, belong to the migrator and are executable by `ops_api` only (never PUBLIC, never `app_core`), and the deployment
 * marker is one row that cannot be deleted or turned back.
 */
function assertT8OpsApi(db) {
  const fail = (msg) => {
    throw new Error(`0034 assertion failed: ${msg}`);
  };
  const one = (sql) => psql(db, sql);
  if (
    one(
      `SELECT pg_has_role('ops_api_server', 'app_core', 'MEMBER') OR pg_has_role('ops_api', 'app_core', 'MEMBER')`,
    ) !== 'f'
  )
    fail('the ops-api login or ops_api still reaches app_core');
  if (one(`SELECT pg_has_role('ops_api_server', 'ops_api', 'USAGE')`) !== 't')
    fail('ops_api_server lost ops_api');
  for (const [relation, col] of [
    ['identity.applicant', 'email_canonical_hmac'],
    ['identity.applicant', 'identity_anchor_hmac'],
    ['identity.applicant', 'google_sub'],
    ['identity.applicant', 'apple_sub'],
    ['identity.applicant', 'telegram_link_token_sha256'],
    ['commerce.order', 'payer_email'],
    ['commerce.parent_pay_link', 'token_sha256'],
    ['vault.document', 'extracted_text'],
    ['vault.document', 'icao_mrz_hmac'],
    ['commerce.fraud_identity_signal', 'email_canonical_hmac'],
    ['apps.compiled_blueprint', 'composite_key'],
  ])
    if (one(`SELECT has_column_privilege('ops_api_server', '${relation}', '${col}', 'SELECT')`) !== 'f')
      fail(`ops_api_server can read ${relation}.${col}`);
  for (const relation of ['identity.auth_session', 'identity.email_otp_challenge', 'identity.oidc_nonce'])
    if (one(`SELECT has_any_column_privilege('ops_api_server', '${relation}', 'SELECT')`) !== 'f')
      fail(`ops_api_server can read ${relation}`);
  for (const relation of [
    'commerce.credit_ledger',
    'commerce.settlement_obligation',
    'commerce.promo_code',
    'commerce."order"',
    'vault.document',
    'identity.applicant',
  ])
    if (
      one(
        `SELECT has_any_column_privilege('ops_api_server', '${relation}', 'UPDATE') OR has_table_privilege('ops_api_server', '${relation}', 'DELETE')`,
      ) !== 'f'
    )
      fail(`ops_api_server can UPDATE or DELETE ${relation}`);
  const definers = [
    'commerce.api_lock_applicant(uuid)',
    'commerce.api_lock_order(uuid)',
    'commerce.api_unlock_dispute_swap(uuid, uuid)',
    'commerce.api_release_held_credit(uuid, char, uuid, uuid)',
    'commerce.api_release_credits_after_settle(uuid)',
    'identity.api_find_applicant_by_email_hmac(text)',
  ];
  for (const sig of definers) {
    const row = one(
      `SELECT p.prosecdef || '/' || pg_get_userbyid(p.proowner) || '/' || coalesce(array_to_string(p.proconfig, ','), '') || '/' || has_function_privilege('ops_api', p.oid, 'EXECUTE') || '/' || has_function_privilege('app_core', p.oid, 'EXECUTE') || '/' || has_function_privilege('public', p.oid, 'EXECUTE') FROM pg_proc p WHERE p.oid = to_regprocedure('${sig}')`,
    );
    if (row !== 'true/migrator/search_path=pg_catalog, pg_temp/true/false/false')
      fail(`${sig} is not SECURITY DEFINER / migrator / pinned / ops_api-only (${row})`);
  }
  if (one(`SELECT to_regprocedure('commerce.api_lock_obligation(uuid)') IS NULL`) !== 't')
    fail('commerce.api_lock_obligation exists (the ruling dropped it)');
  if (
    one(`SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_so_ops_insert_guard' AND NOT tgisinternal`) !==
    '1'
  )
    fail('trg_so_ops_insert_guard is missing');
  if (one(`SELECT count(*), bool_or(rehearsal_ever) FROM ops.deployment_marker`) !== '1|f')
    fail('ops.deployment_marker is not one false row');
  if (
    one(
      `SELECT count(*) FROM pg_trigger WHERE tgrelid = 'ops.deployment_marker'::regclass AND NOT tgisinternal`,
    ) !== '2'
  )
    fail('ops.deployment_marker lacks its row and truncate triggers');
}

/**
 * T8 P8a / 0035 + 0036: the Article 9 lock and the Wiki spend gate. Every function pins its search_path, is owned by the migrator and is revoked from PUBLIC; the 4-argument override is gone; the erasure
 * ledger is granted to nobody (the definers write it as the owner) and the withdrawal definer is executable by app_core only.
 */
function assertT8Art9(db) {
  const fail = (msg) => {
    throw new Error(`0035/0036 assertion failed: ${msg}`);
  };
  const one = (sql) => psql(db, sql);
  const definers = [
    // [signature, SECURITY DEFINER, roles that may EXECUTE (the others may not)]
    ['vault.api_override_document(uuid, char, uuid, text, text)', true, ['ops_api']],
    ['vault.withdraw_art9_upload(uuid, uuid, uuid)', true, ['app_core']],
    ['vault.is_art9_special_category(text, text)', false, []],
    ['vault.art9_consent_required(text)', false, []],
    ['ops.raise_ticket_once(uuid, text, text, text, jsonb)', true, ['app_core']],
    ['compliance.purge_erasure_ledger(integer)', true, []],
    ['compliance.guard_erasure_ledger()', false, []],
    ['econ.wiki_spend_gate()', true, ['wiki_writer']],
  ];
  for (const [sig, definer, allowed] of definers) {
    const row = one(
      `SELECT p.prosecdef || '/' || pg_get_userbyid(p.proowner) || '/' || coalesce(array_to_string(p.proconfig, ','), '') || '/' || has_function_privilege('public', p.oid, 'EXECUTE') FROM pg_proc p WHERE p.oid = to_regprocedure('${sig}')`,
    );
    if (!row.startsWith(`${definer}/migrator/search_path=pg_catalog`) || !row.endsWith('/false'))
      fail(`${sig} is not owned by the migrator with a pinned search_path and no PUBLIC execute (${row})`);
    for (const role of ['app_core', 'ops_api', 'ops_api_server', 'wiki_writer', 'telemetry_writer']) {
      const may =
        one(`SELECT has_function_privilege('${role}', to_regprocedure('${sig}'), 'EXECUTE')`) === 't';
      // the ops-api login holds ops_api (and nothing of app_core, 0034), so it may execute what ops_api may
      const expected = allowed.includes(role) || (role === 'ops_api_server' && allowed.includes('ops_api'));
      if (may !== expected) fail(`${sig}: ${role} ${may ? 'may' : 'may not'} EXECUTE, expected the opposite`);
    }
  }
  if (one(`SELECT to_regprocedure('vault.api_override_document(uuid, char, uuid, text)') IS NULL`) !== 't')
    fail('the 4-argument vault.api_override_document still exists (F-7 dropped it)');
  // the erasure ledger: kind and subject only, no grant to anyone but the owner
  if (
    one(
      `SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod), ',' ORDER BY attnum) FROM pg_attribute WHERE attrelid = 'compliance.erasure_ledger'::regclass AND attnum > 0 AND NOT attisdropped`,
    ) !== 'kind:text,subject_id:uuid,erased_at:timestamp with time zone'
  )
    fail('compliance.erasure_ledger is not (kind, subject_id, erased_at)');
  const ledgerReaders = one(
    `SELECT string_agg(r.rolname, ',') FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
        AND (has_any_column_privilege(r.oid, 'compliance.erasure_ledger', 'SELECT,INSERT,UPDATE,REFERENCES') OR has_table_privilege(r.oid, 'compliance.erasure_ledger', 'DELETE,TRUNCATE'))`,
  );
  if (ledgerReaders !== '' && ledgerReaders !== null)
    fail(`${ledgerReaders} holds a privilege on compliance.erasure_ledger`);
  if (
    one(
      `SELECT count(*) FROM pg_trigger WHERE tgrelid = 'compliance.erasure_ledger'::regclass AND NOT tgisinternal AND tgname IN ('trg_erasure_ledger_row', 'trg_erasure_ledger_truncate')`,
    ) !== '2'
  )
    fail('compliance.erasure_ledger lacks its row and truncate guards');
  if (
    one(
      `SELECT count(*) FROM pg_indexes WHERE schemaname = 'econ' AND indexname = 'ix_ai_usage_ledger_wiki_recent'`,
    ) !== '1'
  )
    fail('the Wiki ledger index of the spend gate is missing');
}

/** M-6: the 0034 down restores the T7 role state (checked on the real login name, not assumed): the login is a member of app_core again and ops_api inherits. */
function assertOpsApiRolesRestoredBy0034Down(db) {
  const row = psql(
    db,
    `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OPS_API_LOGIN}') THEN pg_has_role('${OPS_API_LOGIN}', 'app_core', 'MEMBER')::text ELSE 'no-login' END || '/' || (SELECT rolinherit::text FROM pg_roles WHERE rolname = 'ops_api')`,
  );
  if (row !== 'true/true' && row !== 'no-login/true')
    throw new Error(`the 0034 down did not restore the T7 role state (membership/inherit: ${row})`);
}

/** T7 M-R2 R2+R4 / 0032+0033: the campaign table holds exactly the seed under its fixed id, one campaign is in force, the orders carry the frozen terms (and no longer the old founding-beta flag) and the core may read but not write them. */
function assertT7Campaigns(db) {
  const fail = (msg) => {
    throw new Error(`0032/0033 assertion failed: ${msg}`);
  };
  if (
    psql(
      db,
      `SELECT id || '/' || code || '/' || catalog || '/' || pct || '/' || seat_cap || '/' || status || '/' || source FROM commerce.price_campaign`,
    ) !== '5eed0000-0000-4000-8000-00000000be7a/FOUNDING_BETA/BETA_PRE_VAT/30/50/SCHEDULED/SEED'
  )
    fail('commerce.price_campaign is not exactly the Founding Beta seed');
  if (psql(db, `SELECT count(*) FROM commerce.active_campaign()`) !== '1')
    fail('commerce.active_campaign() does not return the seed');
  if (
    psql(
      db,
      `SELECT has_table_privilege('app_core', 'commerce.price_campaign', 'SELECT'), has_table_privilege('app_core', 'commerce.price_campaign', 'INSERT,UPDATE,DELETE')`,
    ) !== 't|f'
  )
    fail('app_core must only SELECT commerce.price_campaign');
  if (
    psql(
      db,
      `SELECT count(*) FROM information_schema.columns WHERE table_schema = 'commerce' AND table_name = 'order' AND column_name IN ('campaign_id', 'campaign_pct')`,
    ) !== '2'
  )
    fail('commerce.order lacks campaign_id / campaign_pct');
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_constraint WHERE conname IN ('chk_order_campaign_pair', 'chk_order_campaign_pct', 'ex_pc_one_at_a_time')`,
    ) !== '3'
  )
    fail('a campaign constraint is missing');
  if (
    psql(
      db,
      `SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'commerce' AND table_name = 'order' AND column_name = 'founding_beta_applied') || '/' || (SELECT count(*) FROM pg_constraint WHERE conname = 'chk_order_campaign_bridge') || '/' || (SELECT count(*) FROM pg_indexes WHERE indexname = 'idx_order_beta_active') || '/' || (SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_order_campaign_freeze' AND NOT tgisinternal)`,
    ) !== '0/0/0/1'
  )
    fail(
      'the old founding-beta flag, its bridge or its index is still there, or the order freeze trigger is missing',
    );
}

/** T7 M-Q / 0030: the Art. 9 consent evidence kind and its two columns exist, a document consent names its upload (and no other kind does), and the ledger stays append-only. */
function assertT7Art9Consent(db) {
  const fail = (msg) => {
    throw new Error(`0030 assertion failed: ${msg}`);
  };
  if (
    psql(
      db,
      `SELECT count(*) FROM information_schema.columns WHERE table_schema = 'identity' AND table_name = 'consent_record' AND column_name IN ('document_id', 'slot_group_id')`,
    ) !== '2'
  )
    fail('identity.consent_record lacks document_id / slot_group_id');
  if (
    psql(
      db,
      `SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname = 'trg_consent_append_only' AND tgrelid = 'identity.consent_record'::regclass`,
    ) !== '1'
  )
    fail('the consent ledger is no longer append-only');
  if (
    psql(
      db,
      `SELECT pg_get_constraintdef(oid) LIKE '%ART9_HEALTH_UPLOAD%' FROM pg_constraint WHERE conname = 'consent_record_consent_kind_check'`,
    ) !== 't'
  )
    fail('the consent kind CHECK does not admit ART9_HEALTH_UPLOAD');
}

/** T7 M-0.2 / 0026: the curator inbox admits the system re-audit kind only from the breaker, the two route capabilities are seeded, and re-resolve has its instant column. */
function assertT7M02(db) {
  const fail = (msg) => {
    throw new Error(`0026 assertion failed: ${msg}`);
  };
  if (
    psql(
      db,
      `SELECT string_agg(capability, ',' ORDER BY capability) FROM ops.role_permission WHERE capability IN ('EXPERIMENT_WORK', 'CHANNEL_SPEND_WORK')`,
    ) !== 'CHANNEL_SPEND_WORK,EXPERIMENT_WORK'
  )
    fail('the EXPERIMENT_WORK / CHANNEL_SPEND_WORK capabilities are not seeded');
  if (
    psql(
      db,
      `SELECT count(*) FROM information_schema.columns WHERE table_schema = 'apps' AND table_name = 'application' AND column_name = 'resolve_requested_at'`,
    ) !== '1'
  )
    fail('apps.application.resolve_requested_at is missing');
  if (
    psql(
      db,
      `SELECT pg_get_constraintdef(oid) ~ 'PAID_FLAG_REAUDIT' FROM pg_constraint WHERE conname = 'chk_wcr_source' AND conrelid = 'apps.wiki_curator_request'::regclass`,
    ) !== 't'
  )
    fail('chk_wcr_source does not bind PAID_FLAG_REAUDIT to the breaker');
  // the feedback enrichment is ONE definer app_core may execute: no UPDATE on the answers, nothing for PUBLIC, a pinned search path
  if (
    psql(
      db,
      `SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
              AND has_function_privilege('app_core', p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
              AND NOT has_table_privilege('app_core', 'fb.ai_feedback_event', 'UPDATE')
         FROM pg_proc p WHERE p.oid = to_regprocedure('fb.fn_enrich_feedback(uuid, uuid, boolean, text[], boolean, varchar)')`,
    ) !== 't'
  )
    fail('fb.fn_enrich_feedback is not a closed definer (or app_core can UPDATE the answers)');
  // R1: the ops-api login is not a member of app_core any more (0034), so the grant is gone: the definer's own body still refuses an ops-api session (second fence)
  if (
    psql(
      db,
      `SELECT prosrc ~ 'FEEDBACK_ENRICH_NOT_FOR_OPS_API' FROM pg_proc WHERE oid = to_regprocedure('fb.fn_enrich_feedback(uuid, uuid, boolean, text[], boolean, varchar)')`,
    ) !== 't'
  )
    fail('fb.fn_enrich_feedback does not refuse an ops-api session');
}

function assertMc2aHardening(db) {
  const fail = (msg) => {
    throw new Error(`0021 assertion failed: ${msg}`);
  };
  // (l) ops_api holds no INSERT/UPDATE/DELETE on any wiki.* relation (the wiki read grants of F-D are SELECT only)
  const wikiWriters = psql(
    db,
    `SELECT string_agg(r.rolname || ':' || c.relname, ',') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN (SELECT oid, rolname FROM pg_roles WHERE rolname IN ('ops_api', 'ops_api_server')) r
      WHERE n.nspname = 'wiki' AND c.relkind IN ('r', 'p', 'v', 'm')
        AND (has_any_column_privilege(r.oid, c.oid, 'INSERT,UPDATE') OR has_table_privilege(r.oid, c.oid, 'DELETE'))`,
  );
  if (wikiWriters !== '' && wikiWriters !== null)
    fail(`(l) ops_api can write wiki relation(s) ${wikiWriters}`);
  // (m) nobody but the migrator can UPDATE the challenge table; the only ops function ops_api may EXECUTE that sets consumed_at is the consume definer
  const challengeWriters = psql(
    db,
    `SELECT string_agg(r.rolname, ',') FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
        AND has_any_column_privilege(r.oid, 'ops.admin_webauthn_challenge', 'UPDATE')`,
  );
  if (challengeWriters !== '' && challengeWriters !== null)
    fail(`(m) ${challengeWriters} can UPDATE ops.admin_webauthn_challenge`);
  const consumers = psql(
    db,
    `SELECT string_agg(p.oid::regprocedure::text, ',' ORDER BY p.oid::regprocedure::text) FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'ops' AND has_function_privilege('ops_api', p.oid, 'EXECUTE') AND p.prosrc ~* 'SET[[:space:]]+consumed_at'`,
  );
  if (consumers !== 'ops.consume_webauthn_challenge(character,text,uuid,bytea,bigint,bytea,bytea,bytea)')
    fail(`(m) ops_api can EXECUTE a challenge consumer other than the definer: ${consumers}`);
  // (n) nobody but the owner writes the retained assertions
  const assertionWriters = psql(
    db,
    `SELECT string_agg(r.rolname, ',') FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
        AND (has_any_column_privilege(r.oid, 'ops.admin_webauthn_assertion', 'INSERT,UPDATE')
             OR has_table_privilege(r.oid, 'ops.admin_webauthn_assertion', 'DELETE,TRUNCATE'))`,
  );
  if (assertionWriters !== '' && assertionWriters !== null)
    fail(`(n) ${assertionWriters} can write ops.admin_webauthn_assertion`);
  // (o) every sweep row is seeded by its migration
  if (psql(db, "SELECT has_table_privilege('app_core', 'ops.sweep_watermark', 'INSERT')") !== 'f')
    fail('(o) app_core can INSERT into ops.sweep_watermark');
  // probe failing controls: each must be false
  if (
    psql(
      db,
      "SELECT has_column_privilege('ops_api_server', 'ops.admin_webauthn_challenge', 'consumed_at', 'UPDATE')",
    ) !== 'f'
  )
    fail('ops_api_server can UPDATE ops.admin_webauthn_challenge.consumed_at');
  if (
    psql(
      db,
      "SELECT has_function_privilege('ops_api_server', 'ops.fn_advance_credential_counter(bytea,bigint)', 'EXECUTE')",
    ) !== 'f'
  )
    fail('ops_api_server can EXECUTE ops.fn_advance_credential_counter');
  // the 45 of 0021, the two route capabilities 0026 seeds (EXPERIMENT_WORK, CHANNEL_SPEND_WORK; asserted by assertT7M02) and the four of 0028 (the price lists)
  if (psql(db, 'SELECT count(*) FROM ops.role_permission') !== '58')
    fail('ops.role_permission is not the 58-row seed');
}

/**
 * Deletes the Valkey WF-02 blueprint cache of the local stack. The cache outlives a dropped database (key = composite key + node-version hash, TTL
 * 1 h) and its payload is a pure function of the wiki versions, so a stale entry is harmless to correctness (WF-02 never trusts row ids from it);
 * flushing keeps a fresh database from serving a blueprint compiled against the previous one's wiki.
 */
function flushBlueprintCache() {
  const valkey = ['compose', '-f', COMPOSE_FILE, 'exec', '-T', 'valkey', 'valkey-cli'];
  const keys = execFileSync('docker', [...valkey, '--scan', '--pattern', 'wiki_blueprint:*'], {
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .map((k) => k.trim())
    .filter((k) => k !== '');
  if (keys.length > 0) execFileSync('docker', [...valkey, 'del', ...keys], { stdio: 'ignore' });
  console.log(`db:reset-local flushed ${keys.length} wiki_blueprint cache key(s)`);
}

const command = process.argv[2];
const database = required('PG_DATABASE');

if (command === 'migrate' || command === 'reset-local') {
  // reset-local: LOCAL PROFILE ONLY. Drops the local dev database first, then migrates as usual.
  if (command === 'reset-local') {
    if ((process.env.INFRA_PROFILE ?? 'local') !== 'local')
      throw new Error('db reset-local runs only with INFRA_PROFILE=local');
    dbmate(database, 'drop');
    flushBlueprintCache();
  }
  dbmate(database, 'up');
  dbosMigrate(database);
  writeFileSync(SCHEMA_FILE, dumpSchema(database));
  codegen(database, TYPES_FILE);
  console.log(`db:migrate OK -> ${database}; wrote db/schema.sql and packages/db/src/generated/db.ts`);
} else if (command === 'reset') {
  // Integration-test databases only: drop + migrate from scratch, no artifact writes.
  if (!database.endsWith('_it'))
    throw new Error(`db reset refuses to touch '${database}' (name must end in _it)`);
  dbmate(database, 'drop');
  dbmate(database, 'up');
  dbosMigrate(database);
  console.log(`db:reset OK -> ${database}`);
} else if (command === 'dev-roles') {
  devRoles();
} else if (command === 'rollback') {
  rollbackOne(database);
  console.log(`db:rollback OK -> ${database}`);
} else if (command === 'rollback-check') {
  const at = process.argv.indexOf('--version');
  const version = at > 0 ? process.argv[at + 1] : latestVersion(database);
  try {
    assertRollbackAllowed(database, version);
    console.log(`rollback-check OK -> ${database} @ ${version ?? 'empty'}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
} else if (command === 'verify') {
  assertMayRollBack0034();
  const scratch = `${database}_migcheck`;
  dbmate(scratch, 'drop');
  try {
    // 0017 re-bodies two pre-existing functions; its down restores them. Record their identity at 0016 (TC-20 1.K(3)(j)).
    const preDir = migrationsBefore('2026120800017');
    try {
      dbmateIn(preDir, scratch, 'up');
    } finally {
      rmSync(preDir, { recursive: true, force: true });
    }
    const fnHashes = psql(scratch, FUNCTION_HASH_SQL);
    dbmate(scratch, 'up');
    devRoles(scratch);
    assertT6Roles(scratch);
    assertStepUpWrappers(scratch);
    assertMc2aHardening(scratch);
    assertMc2bCrawlerAdmin(scratch);
    assertMc3AssertionVerdict(scratch);
    assertMc3ManualResolution(scratch);
    assertT7Deltas(scratch);
    assertT7M02(scratch);
    assertT7Holds(scratch);
    assertT7Art9Consent(scratch);
    assertT7IntentConfirmation(scratch);
    assertT7Campaigns(scratch);
    assertT8OpsApi(scratch);
    assertT8Art9(scratch);
    assertT8Campaigns((statement) => psql(scratch, statement));
    assertT8P13Definers((statement) => psql(scratch, statement));
    assertT8P13bStepUp((statement) => psql(scratch, statement));
    assertT8R5Fences((statement) => psql(scratch, statement));
    assertT8PageRecord((statement) => psql(scratch, statement));
    assertT8RestoreWindow((statement) => psql(scratch, statement));
    assertOpsWriteSurface((statement) => psql(scratch, statement));
    const first = dumpSchema(scratch);
    // each of the newest migrations in turn: its down alone must leave EXACTLY the schema of the migrations before it (compared with a database migrated only that far)
    for (const [label, before, previous] of [
      ['0047', '2026122600047', '0046'],
      ['0046', '2026122500046', '0045'],
      ['0045', '2026122400045', '0044'],
      ['0044', '2026122400044', '0043'],
      ['0043', '2026122400043', '0042'],
      ['0042', '2026122400042', '0041'],
      ['0041', '2026122400041', '0040'],
      ['0040', '2026122300040', '0039'],
      ['0039', '2026122300039', '0038'],
      ['0038', '2026121900038', '0037'],
      ['0037', '2026121900037', '0036'],
      ['0036', '2026121900036', '0035'],
      ['0035', '2026121900035', '0034'],
      ['0034', '2026121900034', '0033'],
      ['0033', '2026121800033', '0032'],
      ['0032', '2026121800032', '0031'],
      ['0031', '2026121800031', '0030'],
      ['0030', '2026121700030', '0029'],
      ['0029', '2026121700029', '0028'],
      ['0028', '2026121500028', '0027'],
      ['0027', '2026121500027', '0026'],
      ['0026', '2026121400026', '0025'],
      ['0025', '2026121400025', '0024'],
      ['0024', '2026121200024', '0023'],
      ['0023', '2026121200023', '0022'],
      ['0022', '2026121000022', '0021'],
      ['0021', '2026121000021', '0020'],
      ['0020', '2026121000020', '0019'],
      ['0019', '2026120800019', '0018'],
      ['0018', '2026120800018', '0017'],
    ]) {
      rollbackOne(scratch);
      if (label === '0034') assertOpsApiRolesRestoredBy0034Down(scratch);
      const reference = `${scratch}_at${previous}`;
      dbmate(reference, 'drop');
      try {
        const dir = migrationsBefore(before);
        try {
          dbmateIn(dir, reference, 'up');
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        if (
          withoutFoundingBetaColumn(dumpSchema(reference)) !== withoutFoundingBetaColumn(dumpSchema(scratch))
        )
          throw new Error(`the ${label} down did not restore the schema of ${previous} byte-for-byte`);
      } finally {
        dbmate(reference, 'drop');
      }
    }
    // 0017 is now the latest migration: its down alone must restore the two re-bodied functions and leave no ACL for the new roles
    rollbackOne(scratch);
    // TC-20 1.K(3)(i): the roles survive a down (cluster-wide) but hold no privilege
    const residualAcl = psql(scratch, RESIDUAL_ACL_SQL);
    if (residualAcl !== '0')
      throw new Error(`the 0017 down left ${residualAcl} ACL entr(ies) for the T6 group roles`);
    if (psql(scratch, FUNCTION_HASH_SQL) !== fnHashes)
      throw new Error(
        'the 0017 down did not restore commerce.credit_before_insert_guard / identity.snapshot_quota_tombstone_before_delete byte-for-byte',
      );
    for (let i = 31; i < migrationCount(); i += 1) rollbackOne(scratch); // 0047, 0046, 0045, 0044, 0043, 0042, 0041, 0040, 0039, 0038, 0037, 0036, 0035, 0034, 0033, 0032, 0031, 0030, 0029, 0028, 0027, 0026, 0025, 0024, 0023, 0022, 0021, 0020, 0019, 0018 and 0017 are already down
    const leftover = psql(
      scratch,
      `SELECT count(*) FROM pg_namespace WHERE nspname IN (${APP_SCHEMAS_SQL}, 'dbos_core') AND nspname <> 'public'`,
    );
    if (leftover !== '0') throw new Error('migrate:down left an app schema (or dbos_core) in place');
    dbmate(scratch, 'up');
    const second = dumpSchema(scratch);
    // ENG-T3 Gate 2 / ENG-T4 consult item 4: the core's DBOS schema exists and is owned by dbos_sys; the official rate card is seeded
    const owner = psql(
      scratch,
      "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'dbos_core'",
    );
    // consult-3 Q6: no migration from 0007 on may carry a role password literal (dev passwords come from db:dev-roles).
    for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n >= '2026120600007' && n.endsWith('.sql'))) {
      if (/PASSWORD\s*'/i.test(readFileSync(`${MIGRATIONS_DIR}/${f}`, 'utf8')))
        throw new Error(`${f}: migrations must not contain role password literals`);
    }
    if (owner !== 'dbos_sys') throw new Error(`dbos_core is owned by '${owner}', expected dbos_sys`);
    // T3 review HIGH-1 + ENG-T4 §0.3 5(c) / carry-in C1: every app function pins search_path with pg_catalog FIRST
    // (no shadowing via dbos_core), and every SECURITY DEFINER function is owned by the migrator (the role that runs
    // the migrations), never by a runtime role that could CREATE OR REPLACE it.
    const unpinned = psql(
      scratch,
      `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN (${APP_SCHEMAS_SQL}) AND NOT coalesce(array_to_string(p.proconfig, ',') LIKE 'search_path=pg_catalog,%', false)`,
    );
    if (unpinned !== '0')
      throw new Error(`${unpinned} app function(s) without a pinned pg_catalog-first search_path`);
    // ENG-T5 §2.1 / A6: every SECURITY DEFINER function is owned by the NON-superuser `migrator` (never by the dbmate
    // superuser, never by a runtime role), and no runtime / ops role is a member of it. The one exception is the watchdog's function, whose owner assertT8P13bStepUp pins.
    const foreignDefiners = psql(
      scratch,
      `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles r ON r.oid = p.proowner WHERE n.nspname IN (${APP_SCHEMAS_SQL}) AND p.prosecdef AND p.oid NOT IN (${TERMINATE_FNS.map((fn) => `'${fn}'::regprocedure`).join(', ')}) AND (r.rolname <> 'migrator' OR r.rolsuper OR r.rolbypassrls)`,
    );
    if (foreignDefiners !== '0')
      throw new Error(
        `${foreignDefiners} SECURITY DEFINER function(s) not owned by the non-superuser migrator`,
      );
    const migratorMembers = psql(
      scratch,
      "SELECT count(*) FROM pg_roles rt WHERE rt.rolname IN ('app_core','wiki_writer','ops_local','ops_admin','dbos_sys','ops_api','ops_api_login','ops_api_server','telemetry_writer','feedback_analyst_ro','tel_ingest_login','fb_analyst_login') AND pg_has_role(rt.oid, 'migrator', 'MEMBER')",
    );
    if (migratorMembers !== '0')
      throw new Error(`${migratorMembers} runtime role(s) are members of migrator`);
    const opsGrant = psql(
      scratch,
      "SELECT has_function_privilege('app_core', 'identity.ops_correct_applicant_profile(uuid,date,char,char,timestamptz,char)', 'EXECUTE')",
    );
    if (opsGrant !== 'f')
      throw new Error('app_core can still EXECUTE identity.ops_correct_applicant_profile');
    const rates = psql(scratch, "SELECT count(*) FROM econ.rate_card WHERE valid_from = '2026-01-01'");
    if (rates !== '12') throw new Error(`econ.rate_card has ${rates} official 2026-01-01 rows, expected 12`);
    // TC-19 F-12 / 0019: the EU SKUs of RTE-counselor.answer (4 SKUs x input/output), priced 2026-12-09
    const euRates = psql(
      scratch,
      "SELECT count(*) FROM econ.rate_card WHERE valid_from = '2026-12-09' AND provider IN ('vertex-ai-eu','azure-openai-eu')",
    );
    if (euRates !== '8')
      throw new Error(`econ.rate_card has ${euRates} EU counselor rows (2026-12-09), expected 8`);
    // TC-MA3B-C1: exactly one instance epoch (the blueprint cache key prefix), readable by app_core and writable by nobody at runtime
    const epochs = psql(scratch, 'SELECT count(*) FROM ops.instance_epoch');
    if (epochs !== '1') throw new Error(`ops.instance_epoch has ${epochs} rows, expected 1`);
    const epochWrite = psql(
      scratch,
      "SELECT has_table_privilege('app_core','ops.instance_epoch','INSERT') OR has_table_privilege('app_core','ops.instance_epoch','UPDATE') OR has_table_privilege('app_core','ops.instance_epoch','DELETE')",
    );
    if (epochWrite !== 'f') throw new Error('app_core can write ops.instance_epoch');
    if (first !== second) throw new Error('schema differs between first up and up-after-down');
    const committed = readFileSync(SCHEMA_FILE, 'utf8').replace(/\r\n/g, '\n');
    if (committed !== first)
      throw new Error('db/schema.sql is stale: run `pnpm db:migrate` and commit the result');
    const tmpTypes = `${REPO_ROOT}packages/db/src/generated/.verify-db.ts`;
    codegen(scratch, tmpTypes);
    const fresh = readFileSync(tmpTypes, 'utf8');
    rmSync(tmpTypes, { force: true });
    if (fresh.replace(/\r\n/g, '\n') !== readFileSync(TYPES_FILE, 'utf8').replace(/\r\n/g, '\n')) {
      throw new Error('Kysely types are stale: run `pnpm db:migrate` and commit the result');
    }
    console.log('db:verify OK -> up/down/up clean; schema.sql and Kysely types match a fresh migration');
  } finally {
    dbmate(scratch, 'drop');
    // the 0034 down flipped the ops-api roles cluster-wide: whatever happened above, leave the cluster in the 0034 state when the real database is at 0034 (reviewer P2 M-6)
    try {
      const at = latestVersion(database);
      if (at === undefined || at >= V0034) restoreOpsApiCut(database);
    } catch {
      // the real database does not exist (nothing was migrated): there is no 0034 state to put back
    }
  }
} else {
  console.error(
    'usage: node scripts/db.mjs <migrate|reset-local|rollback|rollback-check|reset|verify|dev-roles>',
  );
  process.exit(2);
}
