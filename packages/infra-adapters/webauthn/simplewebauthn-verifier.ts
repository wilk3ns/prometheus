import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type {
  AssertionVerdict,
  RegistrationVerdict,
  WebAuthnCreationOptions,
  WebAuthnRequestOptions,
  WebAuthnVerifierPort,
} from '@prometheus/infra-ports';

/** The ceremony timeout the options advertise; the challenge row's own expiry (LOGIN 300 s, STEP_UP 120 s) is what the server enforces. */
const CEREMONY_TIMEOUT_MS = 120_000;
/** ES256 (-7) only: the hardware keys of staff are P-256; no RSA, no EdDSA, nothing to downgrade to. */
const ES256 = -7;

const TRANSPORTS: ReadonlySet<string> = new Set([
  'ble',
  'cable',
  'hybrid',
  'internal',
  'nfc',
  'smart-card',
  'usb',
]);

function transportsOf(values: readonly string[] | undefined): AuthenticatorTransportFuture[] {
  const out: AuthenticatorTransportFuture[] = [];
  for (const v of values ?? []) {
    if (v === 'ble' || v === 'cable' || v === 'hybrid' || v === 'internal') out.push(v);
    else if (v === 'nfc' || v === 'smart-card' || v === 'usb') out.push(v);
  }
  return out;
}

/**
 * The `@simplewebauthn/server` adapter (13.x, exact pin). The vendor confinement rule (depcruise) lets only this directory import it. User
 * verification is ALWAYS required: a key that proves possession without a PIN or biometric is not a second factor for a staff action. The
 * options are plain objects built here from the caller's challenge bytes (the caller keeps the hash; the library never owns a challenge).
 */
export class SimpleWebAuthnVerifier implements WebAuthnVerifierPort {
  authenticationOptions(input: {
    readonly rpId: string;
    readonly challenge: Uint8Array;
    readonly allowCredentialIds: readonly string[];
  }): Promise<WebAuthnRequestOptions> {
    return Promise.resolve({
      challenge: Buffer.from(input.challenge).toString('base64url'),
      rpId: input.rpId,
      timeout: CEREMONY_TIMEOUT_MS,
      userVerification: 'required',
      allowCredentials: input.allowCredentialIds.map((id) => ({ id, type: 'public-key' as const })),
    });
  }

  async verifyAuthentication(
    input: Parameters<WebAuthnVerifierPort['verifyAuthentication']>[0],
  ): Promise<AssertionVerdict> {
    const { assertion, credential } = input;
    const response: AuthenticationResponseJSON = {
      id: assertion.id,
      rawId: assertion.rawId,
      type: 'public-key',
      response: {
        clientDataJSON: assertion.response.clientDataJSON,
        authenticatorData: assertion.response.authenticatorData,
        signature: assertion.response.signature,
        ...(assertion.response.userHandle === undefined ? {} : { userHandle: assertion.response.userHandle }),
      },
      ...(assertion.authenticatorAttachment === undefined
        ? {}
        : { authenticatorAttachment: assertion.authenticatorAttachment }),
      clientExtensionResults: {},
    };
    try {
      const verified = await verifyAuthenticationResponse({
        response,
        expectedChallenge: input.isExpectedChallenge,
        expectedOrigin: input.origin,
        expectedRPID: input.rpId,
        requireUserVerification: true,
        credential: {
          id: credential.credentialId,
          publicKey: Uint8Array.from(credential.publicKeyCose),
          counter: credential.signCount,
          transports: transportsOf(credential.transports),
        },
      });
      if (!verified.verified) return { verified: false, reason: 'NOT_VERIFIED' };
      if (!verified.authenticationInfo.userVerified)
        return { verified: false, reason: 'NO_USER_VERIFICATION' };
      return { verified: true, newSignCount: verified.authenticationInfo.newCounter };
    } catch (error) {
      return { verified: false, reason: reasonOf(error) };
    }
  }

  registrationOptions(
    input: Parameters<WebAuthnVerifierPort['registrationOptions']>[0],
  ): Promise<WebAuthnCreationOptions> {
    return Promise.resolve({
      challenge: Buffer.from(input.challenge).toString('base64url'),
      rp: { id: input.rpId, name: input.rpName },
      user: {
        id: Buffer.from(input.userId, 'utf8').toString('base64url'),
        name: input.userName,
        displayName: input.userName,
      },
      pubKeyCredParams: [{ alg: ES256, type: 'public-key' }],
      timeout: CEREMONY_TIMEOUT_MS,
      attestation: 'none',
      excludeCredentials: input.excludeCredentialIds.map((id) => ({ id, type: 'public-key' as const })),
      authenticatorSelection: { userVerification: 'required', residentKey: 'required' },
    });
  }

  async verifyRegistration(
    input: Parameters<WebAuthnVerifierPort['verifyRegistration']>[0],
  ): Promise<RegistrationVerdict> {
    const { response: reg } = input;
    const response: RegistrationResponseJSON = {
      id: reg.id,
      rawId: reg.rawId,
      type: 'public-key',
      response: {
        clientDataJSON: reg.response.clientDataJSON,
        attestationObject: reg.response.attestationObject,
        transports: transportsOf(reg.response.transports),
      },
      ...(reg.authenticatorAttachment === undefined
        ? {}
        : { authenticatorAttachment: reg.authenticatorAttachment }),
      clientExtensionResults: {},
    };
    try {
      const verified = await verifyRegistrationResponse({
        response,
        expectedChallenge: input.isExpectedChallenge,
        expectedOrigin: input.origin,
        expectedRPID: input.rpId,
        requireUserVerification: true,
        supportedAlgorithmIDs: [ES256],
      });
      if (!verified.verified) return { verified: false, reason: 'NOT_VERIFIED' };
      const { credential, aaguid } = verified.registrationInfo;
      return {
        verified: true,
        credentialId: credential.id,
        publicKeyCose: Uint8Array.from(credential.publicKey),
        aaguid: Buffer.from(aaguid.replace(/-/g, ''), 'hex').toString('base64url'),
        signCount: credential.counter,
        transports: (credential.transports ?? []).filter((t) => TRANSPORTS.has(t)),
      };
    } catch (error) {
      return { verified: false, reason: reasonOf(error) };
    }
  }
}

/** The library's message names the failed check (`Unexpected authentication response origin ...`): kept short, it carries no credential data. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN';
}
