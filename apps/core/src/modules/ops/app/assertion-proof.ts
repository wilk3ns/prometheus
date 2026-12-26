import type { WebAuthnAssertionJson, WebAuthnVerifierPort } from '@prometheus/infra-ports';
import { challengeSha256, clientChallengeOf } from '@prometheus/kernel';

/**
 * The one check of a WebAuthn assertion made by a login that is not the ops-api's: the auditor asks it of what was consumed (`AssertionAuditor`), the step-up verifier of what is about to be
 * (`StepUpVerifier`). Bytes in, a closed reason out; nothing is written here.
 */
export type AuditReason =
  'SIGNATURE_VALID' | 'CREDENTIAL_UNKNOWN' | 'CHALLENGE_NOT_SIGNED' | 'SIGNATURE_INVALID';

export interface AssertionBytes {
  readonly challengeSha256: string;
  readonly credentialId: Uint8Array;
  readonly clientDataJson: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly signature: Uint8Array;
  /** `null` when no credential row holds this key any more. */
  readonly publicKeyCose: Uint8Array | null;
}

export interface AssertionProofDeps {
  readonly verifier: WebAuthnVerifierPort;
  readonly rpId: string;
  readonly origin: string;
}

const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

export async function proveAssertion(d: AssertionProofDeps, a: AssertionBytes): Promise<AuditReason> {
  if (a.publicKeyCose === null) return 'CREDENTIAL_UNKNOWN';
  const clientData = b64u(a.clientDataJson);
  const presented = clientChallengeOf(clientData);
  if (presented === undefined || challengeSha256(presented) !== a.challengeSha256)
    return 'CHALLENGE_NOT_SIGNED';
  const credentialId = b64u(a.credentialId);
  const assertion: WebAuthnAssertionJson = {
    id: credentialId,
    rawId: credentialId,
    type: 'public-key',
    response: {
      clientDataJSON: clientData,
      authenticatorData: b64u(a.authenticatorData),
      signature: b64u(a.signature),
    },
    clientExtensionResults: {},
  };
  const verdict = await d.verifier.verifyAuthentication({
    assertion,
    isExpectedChallenge: (c) => challengeSha256(c) === a.challengeSha256,
    origin: d.origin,
    rpId: d.rpId,
    // the counter is checked and advanced inside the database at consumption; signCount 0 turns the library's monotonic check off
    credential: { credentialId, publicKeyCose: a.publicKeyCose, signCount: 0 },
  });
  return verdict.verified ? 'SIGNATURE_VALID' : 'SIGNATURE_INVALID';
}
