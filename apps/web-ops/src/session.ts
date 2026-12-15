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

/**
 * R5a M-2: the tabs of one browser share one server session, so they share its events over a same-origin `BroadcastChannel` (a message bus,
 * not storage: nothing outlives the tabs). Activity in any tab restarts every tab's idle mirror; a sign-out or an expiry in one tab ends the
 * session view (and drops the cached data) in all of them. A message never echoes back: a peer's event is applied locally only.
 */
type PeerEvent =
  { readonly kind: 'activity' } | { readonly kind: 'end'; readonly reason: 'expired' | 'signed-out' };
const CHANNEL_NAME = 'prometheus-ops-session';
let channel: BroadcastChannel | null = null;

function peers(): BroadcastChannel | null {
  if (channel === null && typeof BroadcastChannel === 'function') {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event: MessageEvent<PeerEvent>) => {
      const e = event.data;
      if (e.kind === 'activity') restartIdle();
      else if (e.kind === 'end') endLocally(e.reason);
    };
  }
  return channel;
}

/** Opens the channel (the app calls it once at start, so a tab that has not made a request yet still hears its peers). */
export function joinPeers(): void {
  peers();
}

let warnTimer: ReturnType<typeof setTimeout> | undefined;
let expireTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function clearTimers(): void {
  clearTimeout(warnTimer);
  clearTimeout(expireTimer);
  warnTimer = undefined;
  expireTimer = undefined;
}

/** Called after every authenticated answer of the ops-api: the server's idle window restarted, so does the mirror (here and in every peer tab). */
export function touchSession(): void {
  if (sessionState.value !== 'active') return;
  restartIdle();
  peers()?.postMessage({ kind: 'activity' } satisfies PeerEvent);
}

function restartIdle(): void {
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

/** Ends the session view: timers stop and every subscriber (the query cache) drops what it held for the old session; peer tabs do the same. */
export function endSession(reason: 'expired' | 'signed-out'): void {
  const wasActive = sessionState.value === 'active';
  endLocally(reason);
  if (wasActive) peers()?.postMessage({ kind: 'end', reason } satisfies PeerEvent);
}

/** M-B5 H-7 sweep: the session generation; an answer to a request sent in an earlier one is dropped (`stillSession`). */
let generation = 0;
export function sessionGeneration(): number {
  return generation;
}
export function stillSession(seen: number): boolean {
  return seen === generation;
}

function endLocally(reason: 'expired' | 'signed-out'): void {
  generation += 1;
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
