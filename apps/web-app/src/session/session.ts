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
 *  - one refresh at a time: the boot refresh and every 401 replay of the API client share the same in-flight call (single-flight);
 *  - logout in one tab signs every tab of the origin out (`BroadcastChannel`, a message bus, not storage).
 */

export type SessionStatus = 'unknown' | 'signed_out' | 'signed_in';

export interface SessionAccount {
  readonly applicantId: string;
  readonly profileCompleted: boolean;
}

export type RefreshOutcome = 'signed_in' | 'signed_out' | 'failed';

export interface Session {
  readonly status: ReturnType<typeof signal<SessionStatus>>;
  readonly account: ReturnType<typeof signal<SessionAccount | null>>;
  /** The authenticated API client (bearer + one refresh-and-replay on 401). */
  readonly api: ApiClient;
  /** The client for the auth routes themselves (no bearer, no refresh loop). */
  readonly auth: ApiClient;
  readonly token: AccessTokenHolder;
  /** Mints a new access token from the cookie. Shared by every caller while one is in flight. */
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

export function createSession(
  options: { readonly fetch?: typeof fetch; readonly channel?: boolean } = {},
): Session {
  const status = signal<SessionStatus>('unknown');
  const account = signal<SessionAccount | null>(null);
  const token = createAccessTokenHolder();
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  const auth = createApiClient(fetchOption);
  const bus =
    options.channel !== false && typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(CHANNEL)
      : null;
  const tell = (message: Message): void => bus?.postMessage(message);

  let inFlight: Promise<RefreshOutcome> | null = null;
  let booting: Promise<RefreshOutcome> | null = null;

  const adopt = (tokens: SessionTokens): void => {
    token.set(tokens.access_token);
    account.value = { applicantId: tokens.applicant_id, profileCompleted: tokens.profile_completed };
    status.value = 'signed_in';
  };

  const clear = (): void => {
    token.set(null);
    account.value = null;
    status.value = 'signed_out';
  };

  function refresh(): Promise<RefreshOutcome> {
    inFlight ??= auth
      .post<SessionTokens>(apiPath`/api/v1/auth/refresh`)
      .then((tokens): RefreshOutcome => {
        adopt(tokens);
        return 'signed_in';
      })
      .catch((error: unknown): RefreshOutcome => {
        // 401 (no / expired / revoked cookie) or 403 (origin refused): there is no session. Anything else is a failure to retry.
        if (error instanceof ApiProblemError && (error.status === 401 || error.status === 403)) {
          clear();
          return 'signed_out';
        }
        if (status.value === 'unknown') status.value = 'signed_out';
        return 'failed';
      })
      .finally(() => {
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
    if (event.data.kind === 'signed_in' && status.value !== 'signed_in') void refresh();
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
        try {
          const probe = await auth.get<SessionProbeResponse>(apiPath`/api/v1/auth/session`);
          if (!probe.signed_in) {
            clear();
            return 'signed_out';
          }
        } catch {
          // the probe is only an optimisation: without it the refresh itself answers
        }
        return refresh();
      })().finally(() => {
        booting = null;
      });
      return booting;
    },
    signedIn(tokens) {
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
