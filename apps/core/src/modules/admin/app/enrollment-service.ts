import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AdminRole } from '@prometheus/contracts';
import type {
  WebAuthnCreationOptions,
  WebAuthnRegistrationJson,
  WebAuthnVerifierPort,
} from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';

export class EnrollmentError extends Error {
  override readonly name = 'EnrollmentError';
}

/** The provisioning writes: `admin_user` rows and the two migrator-owned credential RPCs. The runtime logins hold none of them. */
export interface ProvisioningStore {
  createAdmin(row: { id: string; email: string; displayName: string; role: AdminRole }): Promise<void>;
  findAdminByEmail(
    email: string,
  ): Promise<{ id: string; role: AdminRole; status: string; mfaEnrolled: boolean } | undefined>;
  activeCredentialIds(adminId: string): Promise<string[]>;
  enrollCredential(row: {
    id: string;
    adminId: string;
    credentialId: string;
    publicKeyCose: Uint8Array;
    aaguid: string;
    transports: readonly string[];
    signCount: number;
  }): Promise<void>;
  /** Suspends the admin and revokes every live session (a suspended admin loses access at the next request). */
  suspend(adminId: string): Promise<void>;
  revokeCredential(credentialIdB64u: string): Promise<boolean>;
}

/** What `enroll-start` writes to a local file and `enroll-finish` reads back (the challenge never goes to the database). */
export interface EnrollmentState {
  readonly version: 1;
  readonly adminId: string;
  readonly email: string;
  /** base64url of the challenge bytes. */
  readonly challenge: string;
  readonly createdAt: string;
  readonly options: WebAuthnCreationOptions;
}

/** What `enroll-finish` needs of the state file (the file is a local, operator-held artefact: read it strictly, never trust its shape). */
export const EnrollmentStateFile = z.object({
  version: z.literal(1),
  adminId: z.uuid(),
  email: z.string().max(320),
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  createdAt: z.iso.datetime(),
});
export type EnrollmentStateFile = z.infer<typeof EnrollmentStateFile>;

const EMAIL = /^[^@\s]+@[^@\s]+$/;
export const ENROLLMENT_TTL_MS = 10 * 60_000;

export interface EnrollmentDeps {
  readonly store: ProvisioningStore;
  readonly verifier: WebAuthnVerifierPort;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly rpId: string;
  readonly origin: string;
}

/**
 * Admin bootstrap and enrollment (TC-19 F-15): no runtime path, only `pnpm ops:admin` as the migrator. A new admin has NO credential and so cannot log
 * in until a hardware key is enrolled; the first SUPER_ADMIN is created here too. In T6 the registration response comes from the software
 * authenticator; in T7 from the enrollment page.
 */
export class EnrollmentService {
  constructor(private readonly d: EnrollmentDeps) {}

  async create(input: { email: string; displayName: string; role: string }): Promise<{ id: string }> {
    const email = input.email.trim().toLowerCase();
    const role = AdminRole.safeParse(input.role);
    if (!EMAIL.test(email)) throw new EnrollmentError('email is not an address');
    if (!role.success) throw new EnrollmentError('role is not one of the five admin roles');
    const displayName = input.displayName.trim();
    if (displayName.length < 1 || displayName.length > 80)
      throw new EnrollmentError('display name must be 1 to 80 characters');
    if ((await this.d.store.findAdminByEmail(email)) !== undefined)
      throw new EnrollmentError('this admin already exists');
    const id = this.d.ids.next();
    await this.d.store.createAdmin({ id, email, displayName, role: role.data });
    return { id };
  }

  async enrollStart(emailInput: string): Promise<EnrollmentState> {
    const email = emailInput.trim().toLowerCase();
    const admin = await this.d.store.findAdminByEmail(email);
    if (admin === undefined) throw new EnrollmentError('no such admin');
    if (admin.status !== 'ACTIVE') throw new EnrollmentError('the admin is not ACTIVE');
    const challenge = randomBytes(32);
    const options = await this.d.verifier.registrationOptions({
      rpId: this.d.rpId,
      rpName: 'Prometheus Ops',
      userId: admin.id,
      userName: email,
      challenge,
      excludeCredentialIds: await this.d.store.activeCredentialIds(admin.id),
    });
    return {
      version: 1,
      adminId: admin.id,
      email,
      challenge: challenge.toString('base64url'),
      createdAt: this.d.clock.now().toISOString(),
      options,
    };
  }

  async enrollFinish(
    state: EnrollmentStateFile,
    response: WebAuthnRegistrationJson,
  ): Promise<{ credentialId: string }> {
    if (this.d.clock.now().getTime() - Date.parse(state.createdAt) > ENROLLMENT_TTL_MS)
      throw new EnrollmentError('the enrollment challenge expired; run enroll-start again');
    const verdict = await this.d.verifier.verifyRegistration({
      response,
      isExpectedChallenge: (c) => c === state.challenge,
      origin: this.d.origin,
      rpId: this.d.rpId,
    });
    if (!verdict.verified) throw new EnrollmentError(`the registration was refused: ${verdict.reason}`);
    await this.d.store.enrollCredential({
      id: this.d.ids.next(),
      adminId: state.adminId,
      credentialId: verdict.credentialId,
      publicKeyCose: verdict.publicKeyCose,
      aaguid: verdict.aaguid,
      transports: verdict.transports,
      signCount: verdict.signCount,
    });
    return { credentialId: verdict.credentialId };
  }

  async suspend(emailInput: string): Promise<void> {
    const admin = await this.d.store.findAdminByEmail(emailInput.trim().toLowerCase());
    if (admin === undefined) throw new EnrollmentError('no such admin');
    await this.d.store.suspend(admin.id);
  }

  async revokeCredential(credentialIdB64u: string): Promise<void> {
    if (!(await this.d.store.revokeCredential(credentialIdB64u)))
      throw new EnrollmentError('no such credential');
  }
}
