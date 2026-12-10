/**
 * WebAuthnVerifierPort (TC-19 F-15, ADR-020): the ONLY way the admin plane (and, in M-C2, the wiki-curator's independent re-verification) asks
 * "did this hardware key sign this challenge?". The vendor library lives behind it (`packages/infra-adapters/webauthn`). The port deals in plain
 * JSON shapes: the caller owns the challenge bytes (it stores their SHA-256), the verifier never generates or remembers one.
 */
export interface WebAuthnAssertionJson {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly userHandle?: string | undefined;
  };
  readonly authenticatorAttachment?: 'platform' | 'cross-platform' | undefined;
  readonly clientExtensionResults: Readonly<Record<string, unknown>>;
}

export interface WebAuthnRegistrationJson {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string;
    readonly attestationObject: string;
    readonly transports?: readonly string[] | undefined;
  };
  readonly authenticatorAttachment?: 'platform' | 'cross-platform' | undefined;
  readonly clientExtensionResults: Readonly<Record<string, unknown>>;
}

/** A stored credential as the verifier needs it. `credentialId` is base64url. */
export interface WebAuthnCredentialRecord {
  readonly credentialId: string;
  readonly publicKeyCose: Uint8Array;
  /** The counter the verifier compares against. `0` disables the library's monotonic check (the curator's re-verification, F-15 3(d)). */
  readonly signCount: number;
  readonly transports?: readonly string[] | undefined;
}

export interface WebAuthnRequestOptions {
  /** base64url of the challenge bytes. */
  readonly challenge: string;
  readonly rpId: string;
  readonly timeout: number;
  readonly userVerification: 'required';
  readonly allowCredentials: ReadonlyArray<{ readonly id: string; readonly type: 'public-key' }>;
}

export interface WebAuthnCreationOptions {
  readonly challenge: string;
  readonly rp: { readonly id: string; readonly name: string };
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string };
  readonly pubKeyCredParams: ReadonlyArray<{ readonly alg: number; readonly type: 'public-key' }>;
  readonly timeout: number;
  readonly attestation: 'none';
  readonly excludeCredentials: ReadonlyArray<{ readonly id: string; readonly type: 'public-key' }>;
  readonly authenticatorSelection: {
    readonly userVerification: 'required';
    readonly residentKey: 'required';
  };
}

export type AssertionVerdict =
  | { readonly verified: true; readonly newSignCount: number }
  | { readonly verified: false; readonly reason: string };

export interface VerifiedRegistration {
  readonly credentialId: string;
  readonly publicKeyCose: Uint8Array;
  /** 16 bytes, base64url. */
  readonly aaguid: string;
  readonly signCount: number;
  readonly transports: readonly string[];
}

export type RegistrationVerdict =
  | ({ readonly verified: true } & VerifiedRegistration)
  | { readonly verified: false; readonly reason: string };

export interface WebAuthnVerifierPort {
  authenticationOptions(input: {
    readonly rpId: string;
    readonly challenge: Uint8Array;
    readonly allowCredentialIds: readonly string[];
  }): Promise<WebAuthnRequestOptions>;
  /**
   * Verifies one assertion: signature, origin, rpId hash, user presence AND user verification (always required), and the signature counter
   * against `credential.signCount`. `isExpectedChallenge` receives the base64url challenge the client signed (the caller compares its hash
   * with the stored one). Never throws for a bad assertion: a refusal is a verdict.
   */
  verifyAuthentication(input: {
    readonly assertion: WebAuthnAssertionJson;
    readonly isExpectedChallenge: (challengeB64u: string) => boolean;
    readonly origin: string;
    readonly rpId: string;
    readonly credential: WebAuthnCredentialRecord;
  }): Promise<AssertionVerdict>;
  registrationOptions(input: {
    readonly rpId: string;
    readonly rpName: string;
    readonly userId: string;
    readonly userName: string;
    readonly challenge: Uint8Array;
    readonly excludeCredentialIds: readonly string[];
  }): Promise<WebAuthnCreationOptions>;
  verifyRegistration(input: {
    readonly response: WebAuthnRegistrationJson;
    readonly isExpectedChallenge: (challengeB64u: string) => boolean;
    readonly origin: string;
    readonly rpId: string;
  }): Promise<RegistrationVerdict>;
}
