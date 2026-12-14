import { signal } from '@preact/signals';
import {
  apiPath,
  ApiProblemError,
  createAccessTokenHolder,
  createApiClient,
  type AccessTokenHolder,
  type ApiClient,
} from '@prometheus/api-client';
import type { SessionProbeResponse, SessionTokens } from '@prometheus/contracts';

/**
 * ADR-S-T7-07 session of the student app (app. origin), BUILDER-M02B CONTRACTS_FOR_FRONTEND:
 *
 *  - the access token lives in this closure only (`AccessTokenHolder`, JS memory); a reload loses it on purpose;
 *  - the refresh credential is the server's `__Host-prom_rt` cookie (HttpOnly, Secure, SameSite=Strict, Path=/), out of reach of script;
 *    `POST /auth/refresh` and `POST /auth/logout` go with NO body and `credentials: 'same-origin'`, so the browser sends the cookie and
 *    its exact `Origin`, and the server answers without a refresh token in JSON;
 *  - one refresh at a time, ACROSS TABS (R4a H-1): every tab shares the one rotating cookie and the server treats a replaced token as
 *    theft (REUSE_DETECTED revokes the whole family). Within a tab the boot refresh and every 401 replay share one in-flight call; across
 *    tabs the call runs under the Web Locks API (`navigator.locks`, a lock, not storage), so a waiting tab sends the cookie the previous
 *    holder's Set-Cookie already rotated. Without Web Locks a tab waits a random 150-900 ms and re-probes `GET /auth/session` first;
 *  - logout in one tab signs every tab of the origin out (`BroadcastChannel`, a message bus, not storage). A sign-in elsewhere makes the
 *    other tabs re-probe (side-effect free) and only then refresh, under the lock.
 */

/** `unreachable`: the boot check could not reach the server (offline); the app offers a retry, never a second sign-in (R4a N-C). */
export type SessionStatus = 'unknown' | 'unreachable' | 'signed_out' | 'signed_in';

export interface SessionAccount {
  readonly applicantId: string;
  readonly profileCompleted: boolean;
}

export type RefreshOutcome = 'signed_in' | 'signed_out' | 'failed';

/** The slice of the Web Locks API the session uses (injectable for tests). */
export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

/** The slice of a BroadcastChannel the session uses (injectable for tests). */
export interface BusLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export const REFRESH_LOCK = 'prometheus-app-refresh';

export interface Session {
  readonly status: ReturnType<typeof signal<SessionStatus>>;
  readonly account: ReturnType<typeof signal<SessionAccount | null>>;
  /** The authenticated API client (bearer + one refresh-and-replay on 401). */
  readonly api: ApiClient;
  /** The client for the auth routes themselves (no bearer, no refresh loop). */
  readonly auth: ApiClient;
  readonly token: AccessTokenHolder;
  /** Mints a new access token from the cookie. Shared by every caller of the tab while one is in flight; serialised across tabs. */
  refresh(): Promise<RefreshOutcome>;
  /**
   * The page's first session check: `GET /auth/session` (side-effect free, a 200 either way, so a signed-out visitor costs no 401 and
   * no rotation), then the refresh only when a session exists. A failed probe falls back to the refresh.
   */
  boot(): Promise<RefreshOutcome>;
  /** Adopts the tokens a sign-in route answered with. */
  signedIn(tokens: SessionTokens): void;
  /** Marks the profile gate as passed (after `PUT /profile/completion`). */
  profileCompleted(): void;
  logout(): Promise<void>;
  /** Forgets the session locally (an erased account, a refused refresh), and tells the other tabs. */
  forget(): void;
}

const CHANNEL = 'prometheus-app-session';
type Message = { readonly kind: 'signed_out' } | { readonly kind: 'signed_in' };

function defaultLocks(): LockManagerLike | null {
  const locks = (globalThis.navigator as { locks?: LockManagerLike | null } | undefined)?.locks;
  return locks !== undefined && locks !== null && typeof locks.request === 'function' ? locks : null;
}

export function createSession(
  options: {
    readonly fetch?: typeof fetch;
    /** `false`: no cross-tab bus; a `BusLike`: that bus (tests); default: the origin's BroadcastChannel. */
    readonly channel?: boolean | BusLike;
    /** `null`: no Web Locks (the jittered fallback); default: `navigator.locks` when present. */
    readonly locks?: LockManagerLike | null;
    /** The fallback's wait before it re-probes (tests make it 0). */
    readonly jitterMs?: () => number;
  } = {},
): Session {
  const status = signal<SessionStatus>('unknown');
  const account = signal<SessionAccount | null>(null);
  const token = createAccessTokenHolder();
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  const auth = createApiClient(fetchOption);
  const bus: BusLike | null =
    typeof options.channel === 'object'
      ? options.channel
      : options.channel !== false && typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel(CHANNEL)
        : null;
  const locks = options.locks === undefined ? defaultLocks() : options.locks;
  const jitter = options.jitterMs ?? ((): number => 150 + Math.floor(Math.random() * 750));
  const tell = (message: Message): void => bus?.postMessage(message);

  let inFlight: Promise<RefreshOutcome> | null = null;
  // M-B5 H-7 sweep: a rotation answered after a sign-out (or after another account signed in here) belongs to a session that has ended:
  // its tokens are never adopted (the sign-out would be silently undone on a shared device)
  let generation = 0;
  let booting: Promise<RefreshOutcome> | null = null;

  const adopt = (tokens: SessionTokens): void => {
    // M-B5 M-41: tokens of ANOTHER applicant while this tab is signed in (a rotation after a sign-in elsewhere on the shared cookie): the
    // previous session ends first, through the same path as a sign-out (the router clears the cache and runs forgetAll on signed_out)
    const previous = account.value?.applicantId;
    if (status.value === 'signed_in' && previous !== undefined && previous !== tokens.applicant_id) {
      generation += 1;
      token.set(null);
      account.value = null;
      status.value = 'signed_out';
    }
    token.set(tokens.access_token);
    account.value = { applicantId: tokens.applicant_id, profileCompleted: tokens.profile_completed };
    status.value = 'signed_in';
  };

  const clear = (): void => {
    generation += 1;
    token.set(null);
    account.value = null;
    status.value = 'signed_out';
  };

  /** The one POST /auth/refresh of this tab (called only while this tab holds the cross-tab lock, or in the fallback). */
  const rotate = (): Promise<RefreshOutcome> => {
    const started = generation;
    return (
      auth
        // keepalive: a reload while the rotation is in flight still lets the browser store the rotated cookie
        .post<SessionTokens>(apiPath`/api/v1/auth/refresh`, undefined, { keepalive: true })
        .then((tokens): RefreshOutcome => {
          if (started !== generation) return status.value === 'signed_in' ? 'signed_in' : 'signed_out';
          adopt(tokens);
          return 'signed_in';
        })
        .catch((error: unknown): RefreshOutcome => {
          if (started !== generation) return status.value === 'signed_in' ? 'signed_in' : 'signed_out';
          // 401 (no / expired / revoked cookie) or 403 (origin refused): there is no session. Anything else is a failure to retry.
          if (error instanceof ApiProblemError && (error.status === 401 || error.status === 403)) {
            clear();
            return 'signed_out';
          }
          return 'failed';
        })
    );
  };

  /** Side-effect free: does the cookie name a live session? `null` when the probe itself failed. */
  const probe = (): Promise<boolean | null> =>
    auth.get<SessionProbeResponse | undefined>(apiPath`/api/v1/auth/session`).then(
      (answer) => (typeof answer?.signed_in === 'boolean' ? answer.signed_in : null),
      () => null,
    );

  async function serialised(): Promise<RefreshOutcome> {
    if (locks !== null) return locks.request(REFRESH_LOCK, rotate);
    // no Web Locks: spread the tabs out and look before rotating, so two tabs rarely present the same cookie
    await new Promise((done) => setTimeout(done, jitter()));
    const live = await probe();
    if (live === false) {
      clear();
      return 'signed_out';
    }
    return rotate();
  }

  function refresh(): Promise<RefreshOutcome> {
    inFlight ??= serialised().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  const api = createApiClient({
    ...fetchOption,
    token,
    refresh: async () => (await refresh()) === 'signed_in',
  });

  bus?.addEventListener('message', (event: MessageEvent<Message>) => {
    if (event.data.kind === 'signed_out' && status.value !== 'signed_out') clear();
    // another tab signed in: look first (no rotation), then take a token of our own under the lock only if a session exists
    if (event.data.kind === 'signed_in' && status.value !== 'signed_in')
      void probe().then((live) => {
        if (live === true && status.value !== 'signed_in') void refresh();
      });
  });

  return {
    status,
    account,
    api,
    auth,
    token,
    refresh,
    boot() {
      booting ??= (async (): Promise<RefreshOutcome> => {
        // the probe is only an optimisation: when it fails the refresh itself answers
        if ((await probe()) === false) {
          clear();
          return 'signed_out';
        }
        const outcome = await refresh();
        if (outcome === 'failed' && status.value !== 'signed_in') status.value = 'unreachable';
        return outcome;
      })().finally(() => {
        booting = null;
      });
      return booting;
    },
    signedIn(tokens) {
      generation += 1;
      adopt(tokens);
      tell({ kind: 'signed_in' });
    },
    profileCompleted() {
      const current = account.value;
      if (current !== null) account.value = { ...current, profileCompleted: true };
    },
    async logout() {
      try {
        await auth.post(apiPath`/api/v1/auth/logout`);
      } finally {
        clear();
        tell({ kind: 'signed_out' });
      }
    },
    forget() {
      clear();
      tell({ kind: 'signed_out' });
    },
  };
}
