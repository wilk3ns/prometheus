import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { loadOpsAdminCliConfig } from '@prometheus/config';
import { connectAsMigratorCli } from '@prometheus/db';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import {
  EnrollmentError,
  EnrollmentService,
  KyselyProvisioningStore,
  EnrollmentStateFile,
} from '../modules/admin/index.js';
import { OpsAdminUsageError, parseOpsAdminArgs } from './ops-admin-args.js';
import { WebAuthnRegistration } from '@prometheus/contracts';

/**
 * `pnpm --filter @prometheus/core ops:admin create | enroll-start | enroll-finish | suspend | revoke-credential` (TC-19 F-15): the ONLY way an admin
 * user or a credential is created, changed or revoked. It runs as `OPS_ADMIN_DATABASE_URL` (`migrator_local` locally) with `SET ROLE migrator`, and
 * the registration response in T6 comes from the software authenticator (T7: the enrollment page). Exit 0 = done, 2 = usage, 3 = refused, 1 = failure.
 * Output carries ids and counts only.
 */
async function main(): Promise<void> {
  const command = parseOpsAdminArgs(process.argv.slice(2));
  const config = loadOpsAdminCliConfig(process.env);
  const db = await connectAsMigratorCli({
    host: config.postgres.host,
    port: config.postgres.port,
    database: config.postgres.database,
    user: config.postgres.user,
    password: config.postgres.password,
    sslmode: config.postgres.sslmode,
    applicationName: 'ops-admin',
  });
  try {
    const service = new EnrollmentService({
      store: new KyselyProvisioningStore(db),
      verifier: new SimpleWebAuthnVerifier(),
      ids: createUuidV7Generator(systemClock),
      clock: systemClock,
      rpId: config.rpId,
      origin: config.origin,
    });
    switch (command.action) {
      case 'CREATE':
        console.log(
          JSON.stringify(
            await service.create({
              email: command.email,
              displayName: command.name,
              role: command.role,
              reason: command.reason,
            }),
          ),
        );
        return;
      case 'ENROLL_START': {
        const state = await service.enrollStart(command.email);
        writeFileSync(command.out, JSON.stringify(state, null, 2), { mode: 0o600 });
        console.log(JSON.stringify({ adminId: state.adminId, state: command.out, expiresInSeconds: 600 }));
        return;
      }
      case 'ENROLL_FINISH': {
        const state = EnrollmentStateFile.parse(JSON.parse(readFileSync(command.state, 'utf8')));
        const response = WebAuthnRegistration.parse(JSON.parse(readFileSync(command.response, 'utf8')));
        const out = await service.enrollFinish(state, response, command.reason);
        // single use: the challenge file is destroyed once a key is enrolled
        rmSync(command.state, { force: true });
        console.log(JSON.stringify(out));
        return;
      }
      case 'SUSPEND':
        await service.suspend(command.email, command.reason);
        console.log(JSON.stringify({ suspended: true }));
        return;
      case 'REVOKE_CREDENTIAL':
        await service.revokeCredential(command.credentialId, command.reason);
        console.log(JSON.stringify({ revoked: true }));
        return;
    }
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof OpsAdminUsageError || error instanceof EnrollmentError
      ? error.message
      : error instanceof Error
        ? error.name
        : 'unknown failure',
  );
  process.exitCode = error instanceof OpsAdminUsageError ? 2 : error instanceof EnrollmentError ? 3 : 1;
});
