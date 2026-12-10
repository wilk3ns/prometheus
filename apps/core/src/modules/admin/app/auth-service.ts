import { randomBytes } from 'node:crypto';
import {
  ApiError,
  type AdminRole,
  type StepUpOptionsRequest,
  type WebAuthnAssertion,
} from '@prometheus/contracts';
import type { RateLimitPort, WebAuthnRequestOptions, WebAuthnVerifierPort } from '@prometheus/infra-ports';
import { sha256Hex, type IdGen } from '@prometheus/kernel';
import { cleanAudit } from '../domain/audit.js';
import { stepUpActions } from '../domain/permissions.js';
import {
  ADMIN_SESSION_TTL_SECONDS,
  LOGIN_CHALLENGE_TTL_SECONDS,
  STEP_UP_TTL_SECONDS,
  challengeSha256,
  clientChallengeOf,
  payloadSha256,
} from '../domain/step-up.js';
import type { AdminPrincipal, AdminSessionTokens, AdminStore } from './ports.js';

export interface AdminAuthDeps {
  readonly store: AdminStore;
  readonly verifier: WebAuthnVerifierPort;
  readonly tokens: AdminSessionTokens;
  readonly rateLimit: RateLimitPort;
  readonly ids: IdGen;
  /** `ops.<publicBaseDomain>`: the relying-party id of every admin credential. */
  readonly rpId: string;
  /** `https://ops.<publicBaseDomain>`: the only origin an assertion may come from. */
  readonly origin: string;
  /** HMAC of a client address (never the address): the audit log's `ip_hmac`. */
  readonly ipHmac: (ip: string | undefined) => string;
}

const CEREMONY_LIMIT_PER_MINUTE = 10;
const STEP_UP_OPTIONS_LIMIT_PER_MINUTE = 30;

const refused = (): ApiError => new ApiError('UNAUTHENTICATED');

/**
 * The admin plane's authentication (TC-19 F-15): a usernameless WebAuthn login (user verification required) that opens an `aud = 'ops'`,
 * `amr = ['webauthn']` session, and the step-up options that bind a fresh challenge to ONE action and the hash of its exact payload.
 * Every refusal of a login is the same 401; nothing says whether the key, the admin or the challenge was the problem.
 */
export class AdminAuthService {
  constructor(private readonly d: AdminAuthDeps) {}

  /** `POST /admin/auth/login/options`: a 32-byte challenge, stored by its hash for 300 s; no admin is named (discoverable credential). */
  async loginOptions(ip: string | undefined): Promise<WebAuthnRequestOptions> {
    await this.throttle(`ops:login:${ip ?? 'unknown'}`, CEREMONY_LIMIT_PER_MINUTE);
    await this.d.store.purgeStaleChallenges();
    const challenge = randomBytes(32);
    await this.d.store.insertChallenge({
      challengeSha256: sha256Hex(challenge),
      adminId: null,
      purpose: 'LOGIN',
      actionType: null,
      payloadSha256: null,
      ttlSeconds: LOGIN_CHALLENGE_TTL_SECONDS,
    });
    return this.d.verifier.authenticationOptions({ rpId: this.d.rpId, challenge, allowCredentialIds: [] });
  }

  /** `POST /admin/auth/login/verify`: one transaction: challenge, signature, counter, session, audit. */
  async loginVerify(
    assertion: WebAuthnAssertion,
    ip: string | undefined,
  ): Promise<{ readonly token: string; readonly expiresAt: Date; readonly role: AdminRole }> {
    await this.throttle(`ops:login:${ip ?? 'unknown'}`, CEREMONY_LIMIT_PER_MINUTE);
    const presented = clientChallengeOf(assertion.response.clientDataJSON);
    if (presented === undefined) throw refused();
    const sha = challengeSha256(presented);
    const jti = randomBytes(32).toString('base64url');
    const sessionId = this.d.ids.next();
    const outcome = await this.d.store.transaction(async (tx) => {
      const challenge = await tx.lockChallenge(sha, 'LOGIN');
      const credential = await tx.findCredential(assertion.id);
      if (
        challenge === undefined ||
        credential === undefined ||
        credential.revoked ||
        !credential.adminActive
      )
        return undefined;
      const verdict = await this.d.verifier.verifyAuthentication({
        assertion,
        isExpectedChallenge: (c) => challengeSha256(c) === sha,
        origin: this.d.origin,
        rpId: this.d.rpId,
        credential: {
          credentialId: credential.credentialId,
          publicKeyCose: credential.publicKeyCose,
          signCount: credential.signCount,
          transports: credential.transports,
        },
      });
      if (!verdict.verified || !(await tx.advanceCounter(credential.credentialId, verdict.newSignCount)))
        return undefined;
      await tx.consumeChallenge(sha);
      const expiresAt = await tx.insertSession({
        id: sessionId,
        adminId: credential.adminId,
        jtiSha256: sha256Hex(jti),
        ttlSeconds: ADMIN_SESSION_TTL_SECONDS,
      });
      await tx.recordLogin(credential.adminId);
      await tx.insertAudit({
        ...cleanAudit({
          action: 'ADMIN_LOGIN',
          targetType: 'ADMIN_SESSION',
          targetId: sessionId,
          reason: 'webauthn login',
        }),
        eventUuid: this.d.ids.next(),
        adminId: credential.adminId,
        adminRole: credential.adminRole,
        stepUpChallengeSha256: null,
        ipHmac: this.d.ipHmac(ip),
      });
      return { adminId: credential.adminId, role: credential.adminRole, expiresAt };
    });
    if (outcome === undefined) throw refused();
    return {
      token: await this.d.tokens.issue(outcome.adminId, jti, ADMIN_SESSION_TTL_SECONDS),
      expiresAt: outcome.expiresAt,
      role: outcome.role,
    };
  }

  /** The principal behind a bearer token: signature, `aud = 'ops'`, `amr = ['webauthn']`, then the LIVE session and admin rows. */
  async authenticate(authorization: string | undefined): Promise<AdminPrincipal | undefined> {
    const match =
      authorization === undefined ? null : /^Bearer ([A-Za-z0-9._-]{20,4096})$/.exec(authorization);
    const claims = match?.[1] === undefined ? undefined : await this.d.tokens.verify(match[1]);
    return claims === undefined ? undefined : this.d.store.findLiveSession(sha256Hex(claims.jti));
  }

  async logout(principal: AdminPrincipal, ip: string | undefined): Promise<void> {
    await this.d.store.transaction(async (tx) => {
      await tx.revokeSession(principal.sessionId);
      await tx.insertAudit({
        ...cleanAudit({
          action: 'ADMIN_LOGOUT',
          targetType: 'ADMIN_SESSION',
          targetId: principal.sessionId,
          reason: 'session ended',
        }),
        eventUuid: this.d.ids.next(),
        adminId: principal.adminId,
        adminRole: principal.role,
        stepUpChallengeSha256: null,
        ipHmac: this.d.ipHmac(ip),
      });
    });
  }

  /**
   * `POST /admin/step-up/options`: a challenge for ONE action type and the hash of the exact payload, 120 s, single use. The action must exist in
   * the permission table and the caller's role must be allowed to perform it (nobody gets a signature for an action they could not run).
   */
  async stepUpOptions(principal: AdminPrincipal, req: StepUpOptionsRequest): Promise<WebAuthnRequestOptions> {
    await this.throttle(`ops:stepup:${principal.adminId}`, STEP_UP_OPTIONS_LIMIT_PER_MINUTE);
    const roles = stepUpActions().get(req.action_type);
    if (roles === undefined) throw new ApiError('VALIDATION_FAILED', 'unknown step-up action');
    if (!roles.has(principal.role)) throw new ApiError('FORBIDDEN');
    const credentialIds = await this.d.store.activeCredentialIds(principal.adminId);
    if (credentialIds.length === 0) throw new ApiError('STEP_UP_REQUIRED', 'no hardware key is enrolled');
    const challenge = randomBytes(32);
    await this.d.store.insertChallenge({
      challengeSha256: sha256Hex(challenge),
      adminId: principal.adminId,
      purpose: 'STEP_UP',
      actionType: req.action_type,
      payloadSha256: payloadSha256(req.payload),
      ttlSeconds: STEP_UP_TTL_SECONDS,
    });
    return this.d.verifier.authenticationOptions({
      rpId: this.d.rpId,
      challenge,
      allowCredentialIds: credentialIds,
    });
  }

  private async throttle(key: string, limit: number): Promise<void> {
    const rate = await this.d.rateLimit.hit(key, limit, 60);
    if (!rate.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
  }
}
