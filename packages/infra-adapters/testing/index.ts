/**
 * TEST-ONLY adapters: software stand-ins for a user's device (a WebAuthn authenticator) that must never be reachable from a shipped composition.
 * Imported by tests and the local smoke only; `.dependency-cruiser.cjs` forbids every `apps/*\/src` and the production composition from reaching it.
 */
export { SoftAuthenticator, type SoftAuthenticatorOptions } from './webauthn-soft.js';
