#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  openSecrets,
  SecretAccessError,
  SecretsLocationUnavailableError,
} from '@prometheus/infra-adapters/file-secrets';
import { SecretNotFoundError } from '@prometheus/infra-ports';
import { loginAccepted, openSession } from '@prometheus/db';
import { sessionOptions, type PgTarget } from './connection.js';
import { MigrateRefusal } from './errors.js';
import { setRehearsalMarker } from './marker.js';
import { confirmRestore, openRestoreWindow, parseCommand } from './restore-window.js';
import {
  assertRoleSettings,
  assertSealed,
  createMigrationLoginRoles,
  LOGIN_SECRETS,
  proveDevPasswordsFail,
  provisionRoles,
  type LoginPasswords,
  type LoginRole,
} from './roles.js';

/**
 * The `migrate` one-shot (ADR-S-T8-07): the only process that holds the database administrator's password, and the only image that contains SQL. In order:
 * the migration logins with their real passwords (R1 M-7), dbmate up, the DBOS system schemas, the deployment marker (rehearsal only, after N-4), role provisioning from files, the deploy gates (rolconfig, `ops_admin` sealed), then the negative login
 * test with the public development passwords. It prints one JSON line per step (never a value) and exits 0, or 2 on a refusal and 1 on a crash, so compose's `service_completed_successfully`
 * starts nothing over a half-provisioned database. With `restore-open <instant>` or `restore-confirm` it only says that word about a restore (restore-window.ts) and migrates nothing.
 */
const log = (event: string, extra: Record<string, unknown> = {}): void =>
  console.log(JSON.stringify({ service: 'migrate', event, ...extra }));

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === '') throw new MigrateRefusal('SECRET_FORMAT', `${name} is required`);
  return value;
}

function dbmateUrl(target: PgTarget, user: string, password: string): string {
  const u = new URL(`postgres://${target.host}:${String(target.port)}/${target.database}`);
  u.username = user;
  u.password = password;
  u.searchParams.set('sslmode', 'verify-full');
  u.searchParams.set('sslrootcert', target.caPath);
  return u.toString();
}

function runDbmate(url: string, migrationsDir: string): void {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('dbmate/package.json');
  const cli = join(
    dirname(manifest),
    (JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { dbmate: string } }).bin.dbmate,
  );
  // the URL (which carries the administrator's password) goes to the child through its environment, never argv
  const res = spawnSync(
    process.execPath,
    [cli, '--migrations-dir', migrationsDir, '--no-dump-schema', '--wait', 'up'],
    {
      stdio: 'inherit',
      env: { PATH: process.env['PATH'] ?? '', DATABASE_URL: url },
    },
  );
  if (res.status !== 0) throw new Error(`dbmate up failed (exit ${String(res.status)})`);
}

async function runDbosMigrate(url: string): Promise<void> {
  const { DBOS } = (await import(
    pathToFileURL(createRequire(import.meta.url).resolve('@dbos-inc/dbos-sdk')).href
  )) as {
    DBOS: { migrate(url: string, options: { schemaName: string; applicationRole: string }): Promise<void> };
  };
  // the curator keeps `dbos` (wiki_writer); the core gets `dbos_core` (dbos_sys)
  for (const [schemaName, applicationRole] of [
    ['dbos', 'wiki_writer'],
    ['dbos_core', 'dbos_sys'],
  ] as const)
    await DBOS.migrate(url, { schemaName, applicationRole });
}

async function main(): Promise<void> {
  const command = parseCommand(process.argv.slice(2));
  const target: PgTarget = {
    host: env('PG_HOST'),
    port: Number(env('PG_PORT', '5432')),
    database: env('PG_DATABASE'),
    caPath: env('PG_SSLROOTCERT'),
  };
  const vendorMode = env('VENDOR_MODE', 'live');
  if (vendorMode !== 'live' && vendorMode !== 'rehearsal')
    throw new MigrateRefusal('SECRET_FORMAT', "VENDOR_MODE must be 'live' or 'rehearsal'");
  const vaultUrl = process.env['AZURE_KEY_VAULT_URL'];
  const secrets = openSecrets(
    vaultUrl === undefined || vaultUrl === ''
      ? { kind: 'dir', dir: env('SECRETS_DIR', '/run/prometheus/secrets') }
      : { kind: 'key-vault', vaultUrl, identityClientId: env('AZURE_CLIENT_ID') },
    ['pg_admin_password', ...(command.kind === 'migrate' ? Object.values(LOGIN_SECRETS) : [])],
  );
  const adminUser = env('PG_ADMIN_USER', 'postgres');
  const adminPassword = await secrets.getSecret('pg_admin_password');
  if (command.kind !== 'migrate') {
    const admin = await openSession(sessionOptions(target, adminUser, adminPassword));
    try {
      if (command.kind === 'restore-open') {
        const opened = await openRestoreWindow(admin, command.backupCreatedAt);
        log(opened ? 'RESTORE_WINDOW_OPENED' : 'RESTORE_WINDOW_ALREADY_OPEN');
      } else {
        await confirmRestore(admin);
        log('RESTORE_CONFIRMED');
      }
    } finally {
      await admin.end();
    }
    return;
  }
  const passwords = Object.fromEntries(
    await Promise.all(
      (Object.entries(LOGIN_SECRETS) as [LoginRole, string][]).map(
        async ([role, file]) => [role, await secrets.getSecret(file)] as const,
      ),
    ),
  ) as LoginPasswords;

  // R1 M-7: the logins the migrations would create with a development password exist, with the real one, before the first migration runs
  const early = await openSession(sessionOptions(target, adminUser, adminPassword));
  try {
    await createMigrationLoginRoles(early, passwords);
  } finally {
    await early.end();
  }
  log('MIGRATION_LOGINS_CREATED');
  runDbmate(dbmateUrl(target, adminUser, adminPassword), env('MIGRATIONS_DIR', '/app/db/migrations'));
  log('MIGRATIONS_APPLIED');
  await runDbosMigrate(dbmateUrl(target, adminUser, adminPassword));
  log('DBOS_SCHEMAS_APPLIED');

  const admin = await openSession(sessionOptions(target, adminUser, adminPassword));
  try {
    if (vendorMode === 'rehearsal') {
      await setRehearsalMarker(admin, process.env['COMPOSE_PROJECT_NAME']);
      log('REHEARSAL_MARKER_SET');
    }
    await provisionRoles(admin, passwords);
    log('ROLES_PROVISIONED');
    await assertRoleSettings(admin);
    await assertSealed(admin);
    log('GATES_PASSED', { gates: ['rolconfig', 'ops_admin_sealed', 'no_dev_login'] });
  } finally {
    await admin.end();
  }
  await proveDevPasswordsFail(
    (user, password) => loginAccepted(sessionOptions(target, user, password)),
    passwords,
  );
  log('DEV_PASSWORDS_REFUSED');
}

main().catch((error: unknown) => {
  if (
    error instanceof MigrateRefusal ||
    error instanceof SecretAccessError ||
    error instanceof SecretsLocationUnavailableError ||
    error instanceof SecretNotFoundError
  ) {
    console.error(
      JSON.stringify({
        service: 'migrate',
        event: 'BOOT_REFUSED',
        code:
          error instanceof MigrateRefusal
            ? error.code
            : error instanceof SecretAccessError || error instanceof SecretsLocationUnavailableError
              ? error.code
              : 'SECRET_MISSING',
        message: error.message,
      }),
    );
    process.exit(2);
  }
  console.error(
    JSON.stringify({
      service: 'migrate',
      event: 'MIGRATE_FAILED',
      error: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown',
    }),
  );
  process.exit(1);
});
