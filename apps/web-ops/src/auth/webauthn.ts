import { apiPath, deepFreeze, payloadSha256, type DeepReadonly } from '@prometheus/api-client';
import {
  startAuthentication,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { api } from '../api';

/**
 * The two WebAuthn ceremonies of the ops plane as the ops-api implements them (apps/core/src/modules/admin `auth-service.ts`):
 *
 *  - login: `POST /auth/login/options` (discoverable credential, user verification required) -> `navigator.credentials.get()` ->
 *    `POST /auth/login/verify`, whose answer sets the `__Host-ops_session` cookie (ADR-S-T7-08) and names the role;
 *  - step-up: `POST /step-up/options {action_type, payload}` binds a challenge to the canonical-JSON hash of the EXACT payload ->
 *    `navigator.credentials.get()` -> the action's own route with `{payload, assertion}`. The payload is frozen before the options are asked
 *    for, and the same frozen object is shown, hashed and sent (ADR-S-T7-14, WYSIWYS).
 *
 * The assertion never touches storage; it lives for one request.
 */

export interface LoginAnswer {
  readonly expires_at: string;
  readonly role: string;
}

export async function passkeyLogin(): Promise<LoginAnswer> {
  const options = await api.post<PublicKeyCredentialRequestOptionsJSON>(
    apiPath`/api/v1/admin/auth/login/options`,
    {},
  );
  const assertion = await startAuthentication({ optionsJSON: options });
  return api.post<LoginAnswer>(apiPath`/api/v1/admin/auth/login/verify`, { assertion });
}

export async function logout(): Promise<void> {
  await api.post(apiPath`/api/v1/admin/auth/logout`, {});
}

export interface StepUpEnvelope<P> {
  readonly payload: DeepReadonly<P>;
  readonly assertion: AuthenticationResponseJSON;
}

/** Freezes the payload the operator reviewed and returns it with its SHA-256 (hex) for display. */
export async function freezePayload<P extends Record<string, unknown>>(
  payload: P,
): Promise<{ readonly payload: DeepReadonly<P>; readonly sha256: string }> {
  const frozen = deepFreeze(structuredClone(payload));
  return { payload: frozen, sha256: await payloadSha256(frozen) };
}

/** Signs one action's frozen payload with the operator's passkey. */
export async function signStepUp<P extends Record<string, unknown>>(
  actionType: string,
  payload: DeepReadonly<P>,
): Promise<StepUpEnvelope<P>> {
  const options = await api.post<PublicKeyCredentialRequestOptionsJSON>(
    apiPath`/api/v1/admin/step-up/options`,
    {
      action_type: actionType,
      payload,
    },
  );
  const assertion = await startAuthentication({ optionsJSON: options });
  return { payload, assertion };
}

/** A WebAuthn refusal by the browser or the operator (cancel, timeout, no credential): not a server answer. */
export function isCeremonyAbort(error: unknown): boolean {
  return (
    error instanceof Error &&
    ['NotAllowedError', 'AbortError', 'InvalidStateError', 'SecurityError'].includes(error.name)
  );
}
