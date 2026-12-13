/**
 * ADR-S-T7-07: the app.'s access token lives in JS memory only, in this closure. It is never written to Web Storage, IndexedDB or a cookie
 * (the refresh credential is the server's `__Host-` HttpOnly cookie, out of reach of script). A reload loses it on purpose: the refresh
 * route mints a new one.
 */
export interface AccessTokenHolder {
  get(): string | null;
  set(token: string | null): void;
  /** Called after every change; returns the unsubscribe function. */
  subscribe(listener: (token: string | null) => void): () => void;
}

export function createAccessTokenHolder(): AccessTokenHolder {
  let current: string | null = null;
  const listeners = new Set<(token: string | null) => void>();
  return {
    get: () => current,
    set(token) {
      if (token === current) return;
      current = token;
      for (const listener of listeners) listener(token);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
