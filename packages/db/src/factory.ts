import { readFileSync } from 'node:fs';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import type { DB } from './generated/db.js';

/** Database roles the application tier may connect as (migrator/superuser is repo tooling only). */
export type DbRole = 'wiki_writer' | 'app_core';

export interface DbConnectionOptions {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly password: string;
  readonly maxConnections?: number;
  readonly applicationName?: string;
  /** libpq-style TLS mode; `disable` (the default) is for the dev-test profile only (config refuses it elsewhere). */
  readonly sslmode?: 'disable' | 'require' | 'verify-full';
  /** The CA that signed the server certificate (the self-hosted stack root); only with `verify-full`. Unset = the system roots. */
  readonly caPath?: string;
}

/**
 * `pg` TLS option for a libpq `sslmode`: `require` encrypts without verifying the server certificate (libpq
 * semantics), `verify-full` verifies the chain and the host name, `disable` is plaintext. `verify-full` against our own PKI names the CA (`caPath`) and the
 * host the certificate must be valid for (`servername`), because a connection by IP or by a Docker service name is still checked against the right name.
 */
export function sslOptionFor(
  sslmode: DbConnectionOptions['sslmode'],
  tls: { readonly caPath?: string; readonly host?: string } = {},
): pg.ConnectionConfig['ssl'] {
  if (tls.caPath !== undefined && sslmode !== 'verify-full')
    throw new RangeError('a Postgres CA path is meaningful only with sslmode verify-full');
  switch (sslmode) {
    case 'require':
      return { rejectUnauthorized: false };
    case 'verify-full':
      return {
        rejectUnauthorized: true,
        ...(tls.caPath === undefined ? {} : { ca: readFileSync(tls.caPath) }),
        ...(tls.host === undefined ? {} : { servername: tls.host }),
      };
    default:
      return false;
  }
}

export type Database = Kysely<DB>;

/** OID of PostgreSQL `date`. */
const PG_DATE_OID = 1082;
// Calendar dates are returned verbatim ('YYYY-MM-DD'): the default parser builds a local-midnight Date,
// which shifts the day in any non-UTC process. Matches `kysely-codegen --date-parser string`.
pg.types.setTypeParser(PG_DATE_OID, (value: string) => value);

export class DbRoleMismatchError extends Error {
  override readonly name = 'DbRoleMismatchError';
  constructor(
    readonly expected: DbRole,
    readonly actual: string,
  ) {
    super(`Connected as '${actual}' but this process may only run as '${expected}'`);
  }
}

/** Pool/client failure surfaced by the F-1 listeners (a lost connection must never crash the process). */
export interface DbPoolErrorEvent {
  readonly source: 'pool' | 'client';
  readonly code: string | undefined;
  readonly name: string;
}

export type DbPoolErrorSink = (event: DbPoolErrorEvent) => void;

/** Default sink: one structured stderr line with the error class only (messages may carry server detail). */
const defaultSink: DbPoolErrorSink = (event) => {
  console.warn(JSON.stringify({ service: 'db', event: 'DB_SESSION_LOST', severity: 'P1', ...event }));
};

/** SQLSTATE of the last FATAL a client reported, for precise logging by the transaction wrapper (consult item 1). */
const lastClientErrorCode = new WeakMap<pg.PoolClient, string>();

export function lastClientError(client: pg.PoolClient): string | undefined {
  return lastClientErrorCode.get(client);
}

/**
 * F-1 (ENG-T4 §4.1): a terminated backend, a failover or a network reset emits `error` on an idle client and, for
 * a checked-out client, on the client itself. Without a listener Node treats it as an unhandled `error` event and
 * the process exits. The pool removes a failed client, so the listeners only record it; nothing is retried here.
 */
export function instrumentPool(pool: pg.Pool, sink: DbPoolErrorSink = defaultSink): void {
  const code = (error: unknown): string | undefined =>
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  pool.on('error', (error) => {
    sink({ source: 'pool', code: code(error), name: error.name });
  });
  pool.on('connect', (client) => {
    client.on('error', (error) => {
      const c = code(error);
      if (c !== undefined) lastClientErrorCode.set(client, c);
      sink({ source: 'client', code: c, name: error.name });
    });
  });
}

export interface CreatePoolOptions extends DbConnectionOptions {
  readonly user: string;
  readonly sink?: DbPoolErrorSink;
}

/**
 * The ONLY pool constructor. No timeout is ever a startup parameter (consult item 1): `application_name` is the one
 * allowed key, because node-postgres sends `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`
 * and `options` as startup parameters, which PgBouncer drops or refuses; bounds come from role settings (0007) and
 * the per-transaction prelude in `tx.ts`.
 */
export function createPool(options: CreatePoolOptions): pg.Pool {
  const pool = new pg.Pool({
    host: options.host,
    port: options.port,
    database: options.database,
    user: options.user,
    password: options.password,
    ssl: sslOptionFor(options.sslmode, {
      ...(options.caPath === undefined ? {} : { caPath: options.caPath }),
      host: options.host,
    }),
    max: options.maxConnections ?? 5,
    application_name: options.applicationName ?? `prometheus-${options.user}`,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5000,
    connectionTimeoutMillis: 5000,
  });
  instrumentPool(pool, options.sink);
  return pool;
}

export class TransactionTimeoutConfiguredError extends Error {
  override readonly name = 'TransactionTimeoutConfiguredError';
}

/**
 * Boot check (consult item 1): `transaction_timeout` must be 0 outside a transaction on every core pool. Any role,
 * database or server value starts the timer at transaction begin, and `SET LOCAL` cannot then shorten it.
 */
export async function assertNoSessionTransactionTimeout(db: Database): Promise<void> {
  const { rows } = await sql<{ transaction_timeout: string }>`SHOW transaction_timeout`.execute(db);
  if (rows[0]?.transaction_timeout !== '0') {
    throw new TransactionTimeoutConfiguredError(
      `transaction_timeout is ${rows[0]?.transaction_timeout ?? '<unknown>'}; it must stay 0 (per-transaction prelude only)`,
    );
  }
}

/** Minimum server: `transaction_timeout`, the per-class prelude and the L0 design need PostgreSQL 17 (annex H L-5). */
export const MIN_SERVER_VERSION_NUM = 170_000;

export class PostgresVersionError extends Error {
  override readonly name = 'PostgresVersionError';
}

/** Pure half of the boot check: `server_version_num` (e.g. `170004`) must be at least `MIN_SERVER_VERSION_NUM`. */
export function assertServerVersionNum(raw: string | undefined): void {
  const num = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isInteger(num) || num < MIN_SERVER_VERSION_NUM) {
    throw new PostgresVersionError(
      `PostgreSQL >= 17 is required (server_version_num ${raw ?? '<unknown>'}): transaction_timeout does not exist before 17`,
    );
  }
}

/** Boot check (annex H L-5): refuses to start against a server older than 17. */
export async function assertPostgresVersion(db: Database): Promise<void> {
  const { rows } = await sql<{ server_version_num: string }>`SHOW server_version_num`.execute(db);
  assertServerVersionNum(rows[0]?.server_version_num);
}

export class OpsRoleError extends Error {
  override readonly name = 'OpsRoleError';
}

export interface OpsConnectionOptions extends DbConnectionOptions {
  readonly user: string;
}

/** What `connectAsOps` reads about the login before it trusts it (one catalog query). */
export interface OpsLoginFacts {
  readonly superuser: boolean;
  readonly memberOfOpsAdmin: boolean;
  /** `pg_auth_members.inherit_option` of the DIRECT (login, ops_admin) grant; `undefined` = no direct grant. */
  readonly opsAdminInherit: boolean | undefined;
  readonly memberOfAppCore: boolean;
  readonly memberOfWikiWriter: boolean;
}

/**
 * Pure half of the ops login check (consult-3 Q6): the login must be a non-superuser with a DIRECT `ops_admin` grant
 * that is `INHERIT FALSE` (privileges apply only after an explicit `SET ROLE`, never ambiently), and must have no
 * route to `app_core` or `wiki_writer` at all.
 */
export function assertOpsLoginFacts(user: string, f: OpsLoginFacts): void {
  if (f.superuser) throw new OpsRoleError(`'${user}' is a superuser`);
  if (!f.memberOfOpsAdmin || f.opsAdminInherit === undefined) {
    throw new OpsRoleError(`'${user}' must hold a direct membership of ops_admin`);
  }
  if (f.opsAdminInherit) {
    throw new OpsRoleError(`'${user}' inherits ops_admin; grant it WITH INHERIT FALSE, SET TRUE`);
  }
  if (f.memberOfAppCore || f.memberOfWikiWriter) {
    throw new OpsRoleError(`'${user}' must not be a member of app_core or wiki_writer`);
  }
}

/**
 * The ops CLI's connection (consult item 3): a LOGIN role with a direct `INHERIT FALSE` membership of `ops_admin`
 * that is NOT `app_core`, a superuser or the wiki writer, and not a member of either application role. Verified before
 * returning; the same boot checks as the core pools apply.
 */
export async function connectAsOps(options: OpsConnectionOptions): Promise<Database> {
  if (options.user === 'app_core' || options.user === 'wiki_writer' || options.user === 'ops_admin') {
    throw new OpsRoleError(`'${options.user}' is not an ops login role`);
  }
  const pool = createPool({ ...options, applicationName: options.applicationName ?? 'ops-cli' });
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  try {
    const { rows } = await sql<{
      super: boolean;
      ops: boolean;
      inherit: boolean | null;
      app_core: boolean;
      wiki_writer: boolean;
    }>`
      SELECT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS super,
             pg_catalog.pg_has_role(current_user, 'ops_admin', 'MEMBER') AS ops,
             (SELECT m.inherit_option FROM pg_catalog.pg_auth_members m
                WHERE m.roleid = 'ops_admin'::regrole AND m.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
                ORDER BY m.inherit_option DESC LIMIT 1) AS inherit,
             pg_catalog.pg_has_role(current_user, 'app_core', 'MEMBER') AS app_core,
             pg_catalog.pg_has_role(current_user, 'wiki_writer', 'MEMBER') AS wiki_writer`.execute(db);
    const r = rows[0];
    assertOpsLoginFacts(options.user, {
      superuser: r?.super !== false,
      memberOfOpsAdmin: r?.ops === true,
      opsAdminInherit: r?.inherit ?? undefined,
      memberOfAppCore: r?.app_core !== false,
      memberOfWikiWriter: r?.wiki_writer !== false,
    });
    await assertPostgresVersion(db);
    await assertNoSessionTransactionTimeout(db);
    return db;
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

/**
 * What the ops-api login connector reads about the login (TC-21 B-5, ENG-T8 ADR-S-T8-12): the login holds `ops_api` WITH INHERIT TRUE, SET FALSE (its reads and the api_* wrapper EXECUTE come by
 * inheritance, it can never SET ROLE to it) and NOTHING ELSE: no `app_core` (migration 0034 ended that inheritance), no `ops_admin` (every ops_admin capability it needs is a migrator-owned
 * SECURITY DEFINER wrapper that asserts the step-up in the transaction), and none of the rights below, which only a definer may exercise on its behalf.
 */
export interface OpsApiLoginFacts {
  readonly superuser: boolean;
  readonly memberOfWikiWriter: boolean;
  /** Holds `app_core` in any way (membership or inheritance). The only accepted value is `false`. */
  readonly memberOfAppCore: boolean;
  readonly inheritsOpsApi: boolean;
  readonly canSetAppCore: boolean;
  readonly canSetOpsApi: boolean;
  /** The DIRECT (login, ops_admin) grant: `undefined` = none (the only accepted value). */
  readonly opsAdmin: { readonly inherit: boolean; readonly set: boolean } | undefined;
  /** Tables of commerce, vault, identity or wiki it can UPDATE (any column) or DELETE: the only accepted value is none. */
  readonly writableTables: readonly string[];
  /** Student session / OTP / OIDC-nonce tables it can SELECT (any column): the only accepted value is none. */
  readonly readableSecretTables: readonly string[];
}

export const OPS_API_OVERPRIVILEGED = 'OPS_API_OVERPRIVILEGED';

function assertApproverBase(user: string, f: OpsApiLoginFacts): void {
  if (f.superuser) throw new OpsRoleError(`'${user}' is a superuser`);
  if (f.memberOfWikiWriter) throw new OpsRoleError(`'${user}' must not be a member of wiki_writer`);
  if (f.memberOfAppCore)
    throw new OpsRoleError(
      `${OPS_API_OVERPRIVILEGED}: '${user}' holds app_core (the ops-api no longer inherits it)`,
    );
  if (!f.inheritsOpsApi) throw new OpsRoleError(`'${user}' must inherit ops_api (INHERIT TRUE)`);
  if (f.canSetAppCore || f.canSetOpsApi)
    throw new OpsRoleError(`'${user}' must not be able to SET ROLE app_core or ops_api (SET FALSE)`);
  if (f.writableTables.length > 0)
    throw new OpsRoleError(
      `${OPS_API_OVERPRIVILEGED}: '${user}' can UPDATE or DELETE ${f.writableTables.join(', ')} (money, vault, identity and wiki rows change only through definers)`,
    );
  if (f.readableSecretTables.length > 0)
    throw new OpsRoleError(
      `${OPS_API_OVERPRIVILEGED}: '${user}' can SELECT ${f.readableSecretTables.join(', ')} (student sessions, one-time codes and OIDC nonces are never the ops-api's)`,
    );
}

/** The ADMIN API's login (M-C2 reuses it): `ops_admin` must be ABSENT, so no code path of the API can ever SET ROLE to it. */
export function assertOpsApiLoginFacts(user: string, f: OpsApiLoginFacts): void {
  assertApproverBase(user, f);
  if (f.opsAdmin !== undefined) throw new OpsRoleError(`'${user}' must not be a member of ops_admin`);
}

/** The ADMIN API's pool: a login with the memberships of `assertOpsApiLoginFacts`, verified before returning. */
export function connectAsOpsApi(options: OpsConnectionOptions): Promise<Database> {
  return connectApprover(options, assertOpsApiLoginFacts);
}

/**
 * The admin-provisioning CLI's pool (`pnpm ops:admin`, TC-19 F-15): repo tooling, never a runtime path. It logs in as the LOGIN that may
 * `SET ROLE migrator` (`migrator_local` locally, the IaC break-glass login in production) and does so on its one connection, so the migrator-owned
 * `ops.enroll_admin_credential` / `ops.revoke_admin_credential` and the `ops.admin_user` writes are reachable here and nowhere else. Verified before
 * returning: `current_user` must be `migrator`.
 */
export async function connectAsMigratorCli(options: OpsConnectionOptions): Promise<Database> {
  if (['app_core', 'wiki_writer', 'ops_admin', 'ops_api_server'].includes(options.user))
    throw new OpsRoleError(`'${options.user}' is not a provisioning login`);
  const pool = createPool({
    ...options,
    maxConnections: 1,
    applicationName: options.applicationName ?? 'ops-admin',
  });
  pool.on('connect', (client) => {
    // queued ahead of every later query of this connection; a refusal shows up in the `current_user` check below
    client.query('SET ROLE migrator').catch(() => undefined);
  });
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  try {
    const { rows } = await sql<{ current_user: string }>`SELECT current_user`.execute(db);
    if (rows[0]?.current_user !== 'migrator')
      throw new OpsRoleError(`'${options.user}' could not SET ROLE migrator`);
    return db;
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

/** Verified before returning, so a mis-granted credential can never approve with broader (or narrower) privileges than designed. */
async function connectApprover(
  options: OpsConnectionOptions,
  assertFacts: (user: string, f: OpsApiLoginFacts) => void,
): Promise<Database> {
  if (options.user === 'app_core' || options.user === 'wiki_writer' || options.user === 'ops_admin') {
    throw new OpsRoleError(`'${options.user}' is not an ops api login role`);
  }
  const pool = createPool({ ...options, applicationName: options.applicationName ?? 'ops-api' });
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  try {
    const { rows } = await sql<{
      super: boolean;
      wiki: boolean;
      inh_core: boolean;
      inh_api: boolean;
      set_core: boolean;
      set_api: boolean;
      adm: { inherit: boolean; set: boolean } | null;
      writable: string[] | null;
      secrets: string[] | null;
    }>`
      SELECT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS super,
             pg_catalog.pg_has_role(current_user, 'wiki_writer', 'MEMBER') AS wiki,
             pg_catalog.pg_has_role(current_user, 'app_core', 'MEMBER') AS inh_core,
             pg_catalog.pg_has_role(current_user, 'ops_api', 'USAGE') AS inh_api,
             pg_catalog.pg_has_role(current_user, 'app_core', 'SET') AS set_core,
             pg_catalog.pg_has_role(current_user, 'ops_api', 'SET') AS set_api,
             (SELECT jsonb_build_object('inherit', m.inherit_option, 'set', m.set_option) FROM pg_catalog.pg_auth_members m
               WHERE m.roleid = 'ops_admin'::regrole AND m.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
               LIMIT 1) AS adm,
             (SELECT pg_catalog.array_agg(n.nspname || '.' || c.relname ORDER BY n.nspname, c.relname)
                FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname IN ('commerce', 'vault', 'identity', 'wiki') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                 AND (pg_catalog.has_any_column_privilege(current_user, c.oid, 'UPDATE') OR pg_catalog.has_table_privilege(current_user, c.oid, 'DELETE'))) AS writable,
             (SELECT pg_catalog.array_agg(n.nspname || '.' || c.relname ORDER BY c.relname)
                FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'identity' AND c.relname IN ('auth_session', 'email_otp_challenge', 'oidc_nonce')
                 AND pg_catalog.has_any_column_privilege(current_user, c.oid, 'SELECT')) AS secrets`.execute(
      db,
    );
    const r = rows[0];
    assertFacts(options.user, {
      superuser: r?.super !== false,
      memberOfWikiWriter: r?.wiki !== false,
      memberOfAppCore: r?.inh_core !== false,
      inheritsOpsApi: r?.inh_api === true,
      canSetAppCore: r?.set_core !== false,
      canSetOpsApi: r?.set_api !== false,
      opsAdmin: r?.adm == null ? undefined : r.adm,
      writableTables: r?.writable ?? [],
      readableSecretTables: r?.secrets ?? [],
    });
    await assertPostgresVersion(db);
    await assertNoSessionTransactionTimeout(db);
    return db;
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

/**
 * Creates a Kysely instance that logs in as exactly `role` and verifies it (`current_user`) before
 * returning, so a mis-wired credential can never silently run with broader privileges.
 */
export async function connectAs(role: DbRole, options: DbConnectionOptions): Promise<Database> {
  const pool = createPool({ ...options, user: role });
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  try {
    const { rows } = await sql<{ current_user: string }>`SELECT current_user`.execute(db);
    const actual = rows[0]?.current_user ?? '<unknown>';
    if (actual !== role) throw new DbRoleMismatchError(role, actual);
    await assertPostgresVersion(db);
    if (role === 'app_core') await assertNoSessionTransactionTimeout(db);
    return db;
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

export interface TelemetryLoginFacts {
  readonly superuser: boolean;
  readonly canSetTelemetryWriter: boolean;
  readonly inheritsTelemetryWriter: boolean;
  readonly memberOfAppCore: boolean;
  readonly memberOfWikiWriter: boolean;
  readonly memberOfOpsAdmin: boolean;
}

/**
 * Pure half of the telemetry login check (TC-19 F-20): the drain's LOGIN role is not a superuser, may `SET ROLE telemetry_writer` but does
 * NOT inherit it (the transaction wrapper sets it per unit of work), and belongs to no application or ops role.
 */
export function assertTelemetryLoginFacts(user: string, f: TelemetryLoginFacts): void {
  if (f.superuser) throw new OpsRoleError(`'${user}' is a superuser`);
  if (!f.canSetTelemetryWriter) throw new OpsRoleError(`'${user}' must be able to SET ROLE telemetry_writer`);
  if (f.inheritsTelemetryWriter)
    throw new OpsRoleError(`'${user}' inherits telemetry_writer; grant it WITH INHERIT FALSE, SET TRUE`);
  if (f.memberOfAppCore || f.memberOfWikiWriter || f.memberOfOpsAdmin)
    throw new OpsRoleError(`'${user}' must not be a member of app_core, wiki_writer or ops_admin`);
}

/** The telemetry drain's connection: a LOGIN role (`tel_ingest_login`) that reaches `telemetry_writer` only through `SET ROLE`. Verified before returning. */
export async function connectAsTelemetryWriter(options: OpsConnectionOptions): Promise<Database> {
  if (options.user === 'app_core' || options.user === 'wiki_writer' || options.user === 'telemetry_writer') {
    throw new OpsRoleError(`'${options.user}' is not a telemetry login role`);
  }
  const pool = createPool({ ...options, applicationName: options.applicationName ?? 'telemetry-drain' });
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  try {
    const { rows } = await sql<{
      super: boolean;
      can_set: boolean;
      inherits: boolean;
      app_core: boolean;
      wiki_writer: boolean;
      ops_admin: boolean;
    }>`
      SELECT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS super,
             pg_catalog.pg_has_role(current_user, 'telemetry_writer', 'SET') AS can_set,
             pg_catalog.pg_has_role(current_user, 'telemetry_writer', 'USAGE') AS inherits,
             pg_catalog.pg_has_role(current_user, 'app_core', 'MEMBER') AS app_core,
             pg_catalog.pg_has_role(current_user, 'wiki_writer', 'MEMBER') AS wiki_writer,
             pg_catalog.pg_has_role(current_user, 'ops_admin', 'MEMBER') AS ops_admin`.execute(db);
    const r = rows[0];
    assertTelemetryLoginFacts(options.user, {
      superuser: r?.super !== false,
      canSetTelemetryWriter: r?.can_set === true,
      inheritsTelemetryWriter: r?.inherits !== false,
      memberOfAppCore: r?.app_core !== false,
      memberOfWikiWriter: r?.wiki_writer !== false,
      memberOfOpsAdmin: r?.ops_admin !== false,
    });
    await assertPostgresVersion(db);
    await assertNoSessionTransactionTimeout(db);
    return db;
  } catch (error) {
    await db.destroy();
    throw error;
  }
}
