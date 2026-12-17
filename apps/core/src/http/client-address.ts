import type { Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { ApiError } from '@prometheus/contracts';
import {
  isProduction,
  strictClientAddress,
  type ClientAddressFault,
  type InfraProfile,
} from '@prometheus/config';
import type { AppMiddleware, Audience } from './context.js';

/**
 * Where a process reads the visitor's address from (ENG-T8 client address ruling).
 *  - `socket`: the peer of the connection (a developer machine, no proxy).
 *  - `header`: the single header the trusted edge writes. `required` is true on every production profile: there the socket peer is the edge or web-ssr, so
 *    "no address" can never be answered with a fallback (every visitor would share one throttle bucket and the evidence rows would hold a false address).
 */
export type ClientAddressPolicy =
  | { readonly source: 'socket' }
  | { readonly source: 'header'; readonly header: string; readonly required: boolean };

/**
 * The policy a process runs under. A production profile REQUIRES the edge's header (config already refuses to boot without it; the throw here keeps the two from drifting);
 * dev-test reads the header when one is configured (rightmost entry, the old rule) and the socket otherwise.
 */
export function clientAddressPolicyOf(
  profile: InfraProfile,
  header: string | undefined,
): ClientAddressPolicy {
  if (header === undefined) {
    if (isProduction(profile)) throw new Error(`INFRA_PROFILE=${profile} requires a client address header`);
    return { source: 'socket' };
  }
  return { source: 'header', header, required: isProduction(profile) };
}

/** The dev-test rule: behind a trusted proxy only the RIGHTMOST entry was written by infrastructure we trust (reviewer M-C1 C1 M-3). */
function lenientClientAddress(raw: string | undefined): string | undefined {
  const v = raw?.split(',').at(-1)?.trim();
  return v === undefined || v === '' ? undefined : v.slice(0, 64);
}

export interface ClientAddressRead {
  readonly address: string | undefined;
  readonly fault: ClientAddressFault | undefined;
}

type LogLine = (event: Record<string, unknown>) => void;

/** How often one refusal line may repeat per process. */
const LOG_WINDOW_MS = 60_000;

/** One line per window: the first event of a window is logged at once with the count of every event since the last line (itself included). */
class WindowedCounter {
  private windowStart = Number.NEGATIVE_INFINITY;
  private pending = 0;

  /** The count to log now, or `undefined` while the window is still open (the event is only counted). */
  hit(now: number): number | undefined {
    this.pending += 1;
    if (now - this.windowStart < LOG_WINDOW_MS) return undefined;
    this.windowStart = now;
    const count = this.pending;
    this.pending = 0;
    return count;
  }
}

/**
 * Reads the client address under the process's policy, and refuses (or, for a vendor webhook, only logs) a request that has none. One per process: it owns the
 * rate-limited P1 lines, so a flood of refusals is one line a minute with a count, the route key and the reason, never the value.
 */
export class ClientAddressGate {
  private readonly refused = new WindowedCounter();
  private readonly onWebhook = new WindowedCounter();

  constructor(
    readonly policy: ClientAddressPolicy,
    private readonly log: LogLine,
    private readonly now: () => number = Date.now,
  ) {}

  read(c: Context): ClientAddressRead {
    const p = this.policy;
    if (p.source === 'socket') {
      try {
        return { address: getConnInfo(c).remote.address, fault: undefined };
      } catch {
        return { address: undefined, fault: undefined }; // in-process requests (tests) have no socket
      }
    }
    if (!p.required) return { address: lenientClientAddress(c.req.header(p.header)), fault: undefined };
    const strict = strictClientAddress(c.req.header(p.header));
    return { address: strict.address, fault: strict.fault };
  }

  /**
   * The middleware of one route. `public`, `app`, `pay` and every admin route are answered 503 before anything else runs; a `webhook` is never refused for it (the vendor's
   * signature authenticates it and no webhook handler reads the address), only logged.
   */
  guard(audience: Audience | 'admin'): AppMiddleware {
    return async (c, next) => {
      const fault = c.get('clientAddressFault');
      if (fault !== undefined) {
        const webhook = audience === 'webhook';
        const count = (webhook ? this.onWebhook : this.refused).hit(this.now());
        if (count !== undefined)
          this.log({
            event: webhook ? 'CLIENT_ADDRESS_MISSING_ON_WEBHOOK' : 'CLIENT_ADDRESS_REFUSED',
            severity: 'P1',
            route: c.get('routeKey'),
            reason: fault,
            count,
          });
        if (!webhook) throw new ApiError('SERVICE_UNAVAILABLE');
      }
      await next();
    };
  }
}
