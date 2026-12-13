import type { TelemetryBatch, TelemetryEventIn, TelemetryPropValue } from '@prometheus/contracts';

/**
 * @prometheus/telemetry-core: the zero-storage, consent-aware Tier-1 event batcher every web surface shares (ENG-T7 1.1 and M-0 item 4,
 * docs/12 ADR-12.1/12.5, comm 2026-12-13 U-1).
 *
 *  - JS memory only: the session id, the queue and first-touch UTM live in this closure. No cookie, Web Storage, IndexedDB, Cache API or
 *    CookieStore, ever (ESLint zero-storage rule + runtime controls in test/).
 *  - Global Privacy Control (`navigator.globalPrivacyControl`) or the account's `analytics_opt_out` stops collection: nothing is queued and
 *    nothing is sent. The browser's own `Sec-GPC: 1` header is honoured again by the server.
 *  - Client attention events only: the server-authoritative names are refused here (compile time and run time) as the server refuses them.
 *  - Paths are scrubbed before they leave: query and fragment dropped (`#t=`, magic links), `/p/<token>` -> `/p/[REDACTED]`, identifiers
 *    -> placeholders (the client half of the dual-layer normaliser; the server normalises again).
 *  - Micro-batches of <= 20 events and <= 16 KB, flushed every 5 s, at 20 events, and on `pagehide` / hidden (`fetch` keepalive, or
 *    `sendBeacon` when no header is needed).
 *  - Budget: <= 2.8 KB gzipped (hard cap 3.5 KB), measured by test/size-budget.test.ts.
 */

/** The names only the server may state (apps/core tel/domain/rules.ts `SERVER_EVENT_NAMES`; comm 2026-12-13 waterfall row). */
export const SERVER_EVENT_NAMES = [
  'account_registered',
  'intake_completed',
  'match_shortlisted',
  'order_paid',
  'stage6_pack_ready',
  'portal_submitted',
  'counselor_turn',
  'counselor_short_circuit',
  'counselor_throttled',
] as const;
export type ServerEventName = (typeof SERVER_EVENT_NAMES)[number];

/** A client event name: any `[a-z][a-z0-9_]{2,63}` name except a server-authoritative one (a server name is a type error). */
export type ClientEventName<N extends string> = N extends ServerEventName ? never : N;

export type TelemetryProps = Readonly<Record<string, TelemetryPropValue>>;

export interface TelemetryOptions {
  /** Default `/api/v1/telemetry/events` (same origin, ADR-S-T7-10). */
  readonly endpoint?: string;
  readonly locale?: () => 'az' | 'ru' | 'en' | undefined;
  /** Headers for every batch: app.'s `authorization` (in-memory bearer), pay.'s `x-ptn`. A batch with headers is never a beacon. */
  readonly headers?: () => Readonly<Record<string, string>> | undefined;
  /** Start opted out (e.g. app. until `/me` says `analytics_opt_out: false`). */
  readonly optedOut?: boolean;
  readonly flushMs?: number;
}

export interface Telemetry {
  /** The in-memory session id (never persisted; a reload starts a new one, the server coalesces). */
  readonly sessionId: string;
  /** Queues a client event; `false` when it was refused (collection off, server name, malformed name or props). */
  track<N extends string>(name: N & ClientEventName<N>, props?: TelemetryProps): boolean;
  /** Sends what is queued now; `final` prefers a beacon (unload). */
  flush(final?: boolean): void;
  /** The account's `analytics_opt_out` (Art. 21): `true` drops the queue and stops collection. */
  setOptOut(optedOut: boolean): void;
  /** Removes the page listeners and the timer (SPA teardown, tests). */
  dispose(): void;
}

const MAX_EVENTS = 20;
const MAX_BODY = 16_000;
const NAME = /^[a-z][a-z0-9_]{2,63}$/;
const KEY = /^[a-z][a-z0-9_]{0,31}$/;
const TOKEN = /^[a-z0-9][a-z0-9_.:-]{0,47}$/;
const UTM = /^[a-z0-9_.-]{1,64}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SERVER = new Set<string>(SERVER_EVENT_NAMES);

/** The client half of the route normaliser: path only, `/p/<capability>` redacted, identifier segments replaced. */
export function scrubPath(path: string): string {
  const out: string[] = [];
  for (const segment of (path.split(/[?#]/)[0] ?? '').split('/').slice(1)) {
    if (out[out.length - 1] === 'p') {
      out.push('[REDACTED]');
      break;
    }
    out.push(
      UUID.test(segment)
        ? ':id'
        : /^\d{3,}$/.test(segment)
          ? ':n'
          : /^eyJ/.test(segment) || /^[\w-]{24,}$/.test(segment)
            ? ':token'
            : segment,
    );
  }
  return `/${out.join('/')}`.slice(0, 256);
}

const validProps = (props: TelemetryProps): boolean => {
  const entries = Object.entries(props);
  return (
    entries.length <= 16 &&
    JSON.stringify(props).length <= 1024 &&
    entries.every(
      ([k, v]) =>
        KEY.test(k) &&
        (typeof v === 'boolean' ||
          (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 1e6) ||
          (typeof v === 'string' && TOKEN.test(v))),
    )
  );
};

const deviceClass = (ua: string): TelemetryBatch['device_class'] =>
  /bot|crawl|spider/i.test(ua)
    ? 'BOT'
    : /ipad|tablet/i.test(ua)
      ? 'TABLET'
      : /mobi|android|iphone/i.test(ua)
        ? 'MOBILE'
        : 'DESKTOP';

export function createTelemetry(options: TelemetryOptions = {}): Telemetry {
  const endpoint = options.endpoint ?? '/api/v1/telemetry/events';
  const nav = globalThis.navigator as Navigator & { globalPrivacyControl?: boolean };
  const gpc = nav.globalPrivacyControl === true;
  let optedOut = options.optedOut === true;
  let queue: TelemetryEventIn[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const search = new URLSearchParams(location.search);
  const base: Omit<TelemetryBatch, 'events' | 'locale'> = {
    session_id: crypto.randomUUID(),
    device_class: deviceClass(nav.userAgent),
    landing_path: scrubPath(location.pathname),
  };
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign'] as const) {
    const value = search.get(key)?.toLowerCase();
    if (value !== undefined && UTM.test(value)) base[key] = value;
  }

  const send = (events: TelemetryEventIn[], final: boolean): void => {
    const locale = options.locale?.();
    const body = JSON.stringify({ ...base, ...(locale ? { locale } : {}), events });
    const headers = options.headers?.();
    if (final && !headers && nav.sendBeacon?.(endpoint, new Blob([body], { type: 'application/json' })))
      return;
    // best effort by design: an analytics failure must never surface to, or block, the person using the page
    fetch(endpoint, {
      method: 'POST',
      body,
      keepalive: true,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...headers },
    }).catch(() => undefined);
  };

  const flush = (final = false): void => {
    clearTimeout(timer);
    timer = undefined;
    let batch: TelemetryEventIn[] = [];
    let size = 0;
    for (const event of queue.splice(0)) {
      const bytes = JSON.stringify(event).length + 1;
      if (batch.length === MAX_EVENTS || (batch.length > 0 && size + bytes > MAX_BODY - 600)) {
        send(batch, final);
        batch = [];
        size = 0;
      }
      batch.push(event);
      size += bytes;
    }
    if (batch.length > 0) send(batch, final);
  };

  const onHide = (): void => {
    if (document.visibilityState === 'hidden') flush(true);
  };
  const onPageHide = (): void => flush(true);
  addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onHide);

  return {
    sessionId: base.session_id,
    track(name, props) {
      if (gpc || optedOut || !NAME.test(name) || SERVER.has(name) || (props && !validProps(props)))
        return false;
      queue.push({
        event_id: crypto.randomUUID(),
        name,
        occurred_at: new Date().toISOString(),
        path: scrubPath(location.pathname),
        ...(props ? { props: { ...props } } : {}),
      });
      if (queue.length >= MAX_EVENTS) flush();
      else timer ??= setTimeout(flush, options.flushMs ?? 5000);
      return true;
    },
    flush,
    setOptOut(value) {
      optedOut = value;
      if (value) {
        queue = [];
        clearTimeout(timer);
        timer = undefined;
      }
    },
    dispose() {
      flush(true);
      removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onHide);
    },
  };
}
