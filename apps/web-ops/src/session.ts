import { signal } from '@preact/signals';

/**
 * The ops session as the browser can know it (ADR-S-T7-08). The session itself is the `__Host-ops_session` cookie: HttpOnly, so script never
 * sees it, and nothing about it is ever written to storage. What lives here, in memory only, is what the UI needs to render honestly:
 *
 *   unknown     the first `GET /me` has not answered yet
 *   signed-out  no session (a 401 before any sign-in, or after sign-out)
 *   expired     a session ended under us: a 401 mid-work, or 30 minutes passed without one request reaching the ops-api
 *   active      `GET /me` answered 200
 *
 * The 30-minute idle rule is the SERVER's (sliding on `ops.admin_session.last_seen_at`); the client only mirrors it so an operator is told
 * before the next click fails, and never claims a session the server has already ended.
 */
export type SessionState = 'unknown' | 'signed-out' | 'expired' | 'active';

export const OPS_IDLE_MS = 30 * 60 * 1000;
/** The warning shows this long before the idle limit. */
export const OPS_IDLE_WARNING_MS = 2 * 60 * 1000;

export const sessionState = signal<SessionState>('unknown');
/** `true` from 28 minutes without a request until the next request (or the expiry). */
export const idleWarning = signal(false);
/** A one-shot notice for the sign-in screen (why it is showing), held in memory only. */
export const signInNotice = signal<'expired' | 'signed-out' | null>(null);

let warnTimer: ReturnType<typeof setTimeout> | undefined;
let expireTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function clearTimers(): void {
  clearTimeout(warnTimer);
  clearTimeout(expireTimer);
  warnTimer = undefined;
  expireTimer = undefined;
}

/** Called after every authenticated answer of the ops-api: the server's idle window restarted, so does the mirror. */
export function touchSession(): void {
  if (sessionState.value !== 'active') return;
  idleWarning.value = false;
  clearTimers();
  warnTimer = setTimeout(() => {
    idleWarning.value = true;
  }, OPS_IDLE_MS - OPS_IDLE_WARNING_MS);
  expireTimer = setTimeout(() => {
    endSession('expired');
  }, OPS_IDLE_MS);
}

export function startSession(): void {
  sessionState.value = 'active';
  signInNotice.value = null;
  touchSession();
}

/** Ends the session view: timers stop and every subscriber (the query cache) drops what it held for the old session. */
export function endSession(reason: 'expired' | 'signed-out'): void {
  clearTimers();
  idleWarning.value = false;
  const wasActive = sessionState.value === 'active';
  sessionState.value = wasActive && reason === 'expired' ? 'expired' : 'signed-out';
  signInNotice.value = wasActive ? reason : null;
  for (const listener of listeners) listener();
}

/** Something that must forget the old session's data when it ends (the query cache). */
export function onSessionEnd(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
