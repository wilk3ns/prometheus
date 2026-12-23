import type { Context, MiddlewareHandler } from 'hono';
import type { ClientAddressFault } from '@prometheus/config';

/**
 * Shared HTTP request context of apps/core. Module HTTP adapters (`modules/<m>/http`) and the route table use it;
 * it imports nothing from the modules, so there is no dependency cycle.
 */
export interface AuthContext {
  readonly applicantId: string;
  readonly sessionId: string;
  readonly profileCompleted: boolean;
}

/** The admin plane's caller (the ops-api process only; resolved from the live `ops.admin_session` row on every request). */
export interface AdminContext {
  readonly adminId: string;
  readonly role: 'SUPER_ADMIN' | 'OPS_MANAGER' | 'WIKI_EDITOR' | 'STUDENT_SUPPORT' | 'FINANCE_ANALYST';
  readonly sessionId: string;
  /** The capabilities the admin's role holds right now (`ops.role_permission`), loaded with the session row. */
  readonly capabilities: ReadonlySet<string>;
}

export interface AppEnv {
  Variables: {
    traceId: string;
    clientIp: string | undefined;
    /** Set (production profiles only) when the edge supplied no usable client address; the route guard answers it (`ClientAddressGate.guard`). */
    clientAddressFault: ClientAddressFault | undefined;
    auth: AuthContext | undefined;
    admin: AdminContext | undefined;
    /** Route pattern (`POST /api/v1/intake/sessions/:id/messages`) set by the route table. */
    routeKey: string;
  };
}

export type AppContext = Context<AppEnv>;
export type AppMiddleware = MiddlewareHandler<AppEnv>;

/**
 * `public`: anonymous; `app`: aud=app access token (+ profile gate unless exempt); `webhook`: vendor-authenticated in
 * the handler; `pay` (ENG-T4 §4.2): parent payment API authorised by a capability token in the BODY, answered with
 * `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on every response.
 */
export type Audience = 'public' | 'app' | 'webhook' | 'pay';

export type ReplayView = (body: Readonly<Record<string, unknown>>) => Record<string, unknown>;

/**
 * ENG-T4 Q7: re-derives the secret parts of a replayed response (e.g. a PaymentIntent client secret re-read from
 * the provider) from the stored non-sensitive view; nothing secret is ever stored for replay.
 */
export type ReplayHydrate = (
  c: Context<AppEnv>,
  view: Readonly<Record<string, unknown>>,
) => Promise<Record<string, unknown>>;

/** Replay view keeping only the listed (non-sensitive) members. */
export function replayPick(...keys: readonly string[]): ReplayView {
  return (body) => Object.fromEntries(keys.filter((k) => Object.hasOwn(body, k)).map((k) => [k, body[k]]));
}
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteSpec {
  readonly method: HttpMethod;
  readonly path: string;
  /** `app`: requires an `aud=app` access token; the profile gate applies unless the route is exempt. */
  readonly audience: Audience;
  /** Requires `Idempotency-Key: <uuid>` (ENG-T3 §3.1). */
  readonly idempotent?: boolean;
  /**
   * Top-level body members that are credentials of ONE attempt (a bot-check token), like the `Authorization` header: a retry under the same
   * `Idempotency-Key` carries a fresh one, so they are left out of the request hash. Everything else must still be the same request.
   */
  readonly idempotencyCredentialFields?: readonly string[];
  /**
   * T3 review MEDIUM-3: the ONLY part of a 2xx response stored for idempotent replay. It must contain no bearer
   * secret (conversation tokens, deep-link tokens) and no personal data; the full body is kept as a hash only.
   */
  readonly replayView?: ReplayView;
  readonly replayHydrate?: ReplayHydrate;
  readonly bodyLimitBytes?: number;
  readonly handler: (c: AppContext) => Promise<Response>;
}

/** The authenticated principal of an `app` route (set by the identity module's authenticate middleware). */
export function principal(c: AppContext): AuthContext {
  const auth = c.get('auth');
  if (auth === undefined) throw new Error('principal() used on a route without authentication');
  return auth;
}
