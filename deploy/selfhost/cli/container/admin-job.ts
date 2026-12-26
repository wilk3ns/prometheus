// `selfhost:admin`: the provisioning of back-office administrators with the code of `pnpm ops:admin` (the only way an admin or a credential is created, TC-19 F-15). It logs in as the database
// administrator and takes `SET ROLE migrator` on its one connection; `ops_admin` is granted to nobody and stays sealed.
import { connectAsMigratorCli } from '@prometheus/db';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { WebAuthnRegistration } from '@prometheus/contracts';
import {
  EnrollmentError,
  EnrollmentService,
  EnrollmentStateFile,
  KyselyProvisioningStore,
} from '../../../../apps/core/src/modules/admin/index.js';
import { emit, jobRequest, postgresOptions, secret } from './job.js';

export interface AdminJobRequest {
  readonly rpId: string;
  readonly origin: string;
  readonly command:
    | {
        readonly action: 'ENROLL';
        readonly email: string;
        readonly name: string;
        readonly role: string;
        readonly reason: string;
      }
    | {
        readonly action: 'ENROLL_FINISH';
        readonly state: unknown;
        readonly response: unknown;
        readonly reason: string;
      }
    | { readonly action: 'SUSPEND'; readonly email: string; readonly reason: string }
    | { readonly action: 'REVOKE_CREDENTIAL'; readonly credentialId: string; readonly reason: string };
}

async function main(): Promise<void> {
  const { rpId, origin, command } = jobRequest<AdminJobRequest>();
  const db = await connectAsMigratorCli({
    ...postgresOptions(secret('pg_admin_password'), 'selfhost-admin'),
    user: 'postgres',
  });
  try {
    const store = new KyselyProvisioningStore(db);
    const service = new EnrollmentService({
      store,
      verifier: new SimpleWebAuthnVerifier(),
      ids: createUuidV7Generator(systemClock),
      clock: systemClock,
      rpId,
      origin,
    });
    switch (command.action) {
      case 'ENROLL': {
        // an administrator who exists keeps the role and name they have: only a new enrolment challenge is made
        if ((await store.findAdminByEmail(command.email.trim().toLowerCase())) === undefined) {
          const created = await service.create({
            email: command.email,
            displayName: command.name,
            role: command.role,
            reason: command.reason,
          });
          emit({ created: created.id });
        }
        emit({ state: await service.enrollStart(command.email) });
        return;
      }
      case 'ENROLL_FINISH':
        emit(
          await service.enrollFinish(
            EnrollmentStateFile.parse(command.state),
            WebAuthnRegistration.parse(command.response),
            command.reason,
          ),
        );
        return;
      case 'SUSPEND':
        await service.suspend(command.email, command.reason);
        emit({ suspended: true });
        return;
      case 'REVOKE_CREDENTIAL':
        await service.revokeCredential(command.credentialId, command.reason);
        emit({ revoked: true });
        return;
    }
  } catch (error) {
    if (!(error instanceof EnrollmentError)) throw error;
    console.error(error.message);
    process.exitCode = 3;
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.name : 'unknown failure');
  process.exitCode = 1;
});
