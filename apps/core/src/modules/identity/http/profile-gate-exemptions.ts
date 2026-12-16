import type { HttpMethod } from '../../../http/context.js';

/**
 * ENG-T3 §3.3 (+ ENG-T5 U-T4-1): the COMPLETE list of `aud=app` routes exempt from `requireCompletedProfile`. Every other
 * authenticated route is gated (enforced by the route table, proven by the route-table fitness test).
 *   POST /api/v1/auth/*, GET|DELETE /api/v1/auth/sessions[/:id], GET|PUT /api/v1/profile/completion,
 *   PUT /api/v1/account/consents, DELETE /api/v1/account, POST /api/v1/account/delete-cancel (ENG-T5 U-T4-1), PATCH /api/v1/me/privacy (ENG-T6 5.2),
 *   POST /api/v1/me/consents/art9-health/withdraw (ENG-T8 P8a)
 */
export interface GateExemption {
  readonly method: HttpMethod;
  /** Exact route pattern, or a prefix ending in `/*`. */
  readonly path: string;
}

export const PROFILE_GATE_EXEMPTIONS: readonly GateExemption[] = [
  { method: 'POST', path: '/api/v1/auth/*' },
  { method: 'GET', path: '/api/v1/auth/sessions' },
  { method: 'DELETE', path: '/api/v1/auth/sessions/:id' },
  { method: 'GET', path: '/api/v1/profile/completion' },
  { method: 'PUT', path: '/api/v1/profile/completion' },
  { method: 'PUT', path: '/api/v1/account/consents' },
  { method: 'DELETE', path: '/api/v1/account' },
  // ENG-T5 U-T4-1: withdrawing a paused deletion needs no completed profile either
  { method: 'POST', path: '/api/v1/account/delete-cancel' },
  // ENG-T6 5.2: the analytics switch (`PATCH /api/v1/me/privacy`, identity-owned) belongs to the person, not to a completed profile
  { method: 'PATCH', path: '/api/v1/me/privacy' },
  // ENG-T7 M-0.2b: the shell's account state (deletion banner, analytics switch) is read before and after completion alike
  { method: 'GET', path: '/api/v1/me' },
  // ENG-T8 P8a (A1 H-4): withdrawing the Art. 9 consent of an upload belongs to the person, never to a completed profile
  { method: 'POST', path: '/api/v1/me/consents/art9-health/withdraw' },
];

export function isProfileGateExempt(method: HttpMethod, path: string): boolean {
  return PROFILE_GATE_EXEMPTIONS.some(
    (e) =>
      e.method === method && (e.path.endsWith('/*') ? path.startsWith(e.path.slice(0, -1)) : e.path === path),
  );
}
