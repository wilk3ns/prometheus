import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SimpleWebAuthnVerifier } from '../webauthn/index.js';
import { SoftAuthenticator } from '../testing/index.js';

const RP = 'ops.example.eu';
const ORIGIN = 'https://ops.example.eu';
const verifier = new SimpleWebAuthnVerifier();
type VerifyInput = Parameters<typeof verifier.verifyAuthentication>[0];

async function enrolled(auth = new SoftAuthenticator()) {
  const challenge = randomBytes(32);
  const options = await verifier.registrationOptions({
    rpId: RP,
    rpName: 'Prometheus Ops',
    userId: '0190a4f2-7b3c-7cde-8f12-0123456789ab',
    userName: 'ops@example.eu',
    challenge,
    excludeCredentialIds: [],
  });
  const verdict = await verifier.verifyRegistration({
    response: auth.register(options, ORIGIN),
    isExpectedChallenge: (c) => c === challenge.toString('base64url'),
    origin: ORIGIN,
    rpId: RP,
  });
  if (!verdict.verified) throw new Error(`registration refused: ${verdict.reason}`);
  return { auth, credential: verdict };
}

async function assertion(auth: SoftAuthenticator, challenge: Uint8Array, origin = ORIGIN) {
  const options = await verifier.authenticationOptions({
    rpId: RP,
    challenge,
    allowCredentialIds: [auth.credentialIdB64u],
  });
  return { options, response: auth.assert(options, origin) };
}

/** [T6-M-C1][TC-19 F-15][guardrails: WebAuthn step-up G8, security RBAC] the adapter and the software authenticator verify each other, and every refusal is a verdict. */
describe('[T6-M-C1] SimpleWebAuthnVerifier + SoftAuthenticator', () => {
  it('registers (attestation none, UV required) and verifies an assertion; the counter advances', async () => {
    const { auth, credential } = await enrolled();
    expect(credential.credentialId).toBe(auth.credentialIdB64u);
    expect(credential.signCount).toBe(0);
    const challenge = randomBytes(32);
    const { response } = await assertion(auth, challenge);
    const verdict = await verifier.verifyAuthentication({
      assertion: response,
      isExpectedChallenge: (c) => c === challenge.toString('base64url'),
      origin: ORIGIN,
      rpId: RP,
      credential: {
        credentialId: credential.credentialId,
        publicKeyCose: credential.publicKeyCose,
        signCount: 0,
      },
    });
    expect(verdict).toEqual({ verified: true, newSignCount: 1 });
  });

  type Attempt = { readonly input: VerifyInput; readonly storedSignCount: number };
  it.each<[string, (a: SoftAuthenticator) => Promise<Attempt>]>([
    [
      'a different challenge',
      async (auth) => {
        const { response } = await assertion(auth, randomBytes(32));
        return { input: base(auth, response, () => false), storedSignCount: 0 };
      },
    ],
    [
      'the wrong origin',
      async (auth) => {
        const challenge = randomBytes(32);
        const { response } = await assertion(auth, challenge, 'https://evil.example');
        return {
          input: base(auth, response, (c) => c === challenge.toString('base64url')),
          storedSignCount: 0,
        };
      },
    ],
    [
      'no user verification (a key that proved presence only)',
      async (auth) => {
        auth.userVerified = false;
        const challenge = randomBytes(32);
        const { response } = await assertion(auth, challenge);
        return {
          input: base(auth, response, (c) => c === challenge.toString('base64url')),
          storedSignCount: 0,
        };
      },
    ],
    [
      'a counter that did not advance (a cloned key)',
      async (auth) => {
        auth.setSignCount(4);
        const challenge = randomBytes(32);
        const { response } = await assertion(auth, challenge);
        return {
          input: base(auth, response, (c) => c === challenge.toString('base64url')),
          storedSignCount: 9,
        };
      },
    ],
  ])('refuses %s', async (_name, build) => {
    const { auth, credential } = await enrolled();
    const { input, storedSignCount } = await build(auth);
    const verdict = await verifier.verifyAuthentication({
      ...input,
      credential: {
        credentialId: credential.credentialId,
        publicKeyCose: credential.publicKeyCose,
        signCount: storedSignCount,
      },
    });
    expect(verdict.verified).toBe(false);
  });

  it('a signature of another key is refused', async () => {
    const { credential } = await enrolled();
    const stranger = new SoftAuthenticator();
    const challenge = randomBytes(32);
    const { response } = await assertion(stranger, challenge);
    const verdict = await verifier.verifyAuthentication({
      assertion: { ...response, id: credential.credentialId, rawId: credential.credentialId },
      isExpectedChallenge: (c) => c === challenge.toString('base64url'),
      origin: ORIGIN,
      rpId: RP,
      credential: {
        credentialId: credential.credentialId,
        publicKeyCose: credential.publicKeyCose,
        signCount: 0,
      },
    });
    expect(verdict.verified).toBe(false);
  });

  it('a zero-counter authenticator verifies while the stored counter is 0 (both stay 0)', async () => {
    const { auth, credential } = await enrolled(
      new SoftAuthenticator({ counterMode: 'fixed', signCount: 0 }),
    );
    const challenge = randomBytes(32);
    const { response } = await assertion(auth, challenge);
    const verdict = await verifier.verifyAuthentication({
      assertion: response,
      isExpectedChallenge: (c) => c === challenge.toString('base64url'),
      origin: ORIGIN,
      rpId: RP,
      credential: {
        credentialId: credential.credentialId,
        publicKeyCose: credential.publicKeyCose,
        signCount: 0,
      },
    });
    expect(verdict).toEqual({ verified: true, newSignCount: 0 });
  });

  it('a registration with a different challenge or a user-unverified key is refused', async () => {
    const challenge = randomBytes(32);
    const options = await verifier.registrationOptions({
      rpId: RP,
      rpName: 'x',
      userId: 'u',
      userName: 'u',
      challenge,
      excludeCredentialIds: [],
    });
    const unverified = new SoftAuthenticator({ userVerified: false });
    const a = await verifier.verifyRegistration({
      response: unverified.register(options, ORIGIN),
      isExpectedChallenge: (c) => c === challenge.toString('base64url'),
      origin: ORIGIN,
      rpId: RP,
    });
    expect(a.verified).toBe(false);
    const b = await verifier.verifyRegistration({
      response: new SoftAuthenticator().register(options, ORIGIN),
      isExpectedChallenge: () => false,
      origin: ORIGIN,
      rpId: RP,
    });
    expect(b.verified).toBe(false);
  });
});

function base(
  auth: SoftAuthenticator,
  response: VerifyInput['assertion'],
  isExpectedChallenge: (c: string) => boolean,
): VerifyInput {
  return {
    assertion: response,
    isExpectedChallenge,
    origin: ORIGIN,
    rpId: RP,
    credential: { credentialId: auth.credentialIdB64u, publicKeyCose: new Uint8Array(), signCount: 0 },
  };
}
