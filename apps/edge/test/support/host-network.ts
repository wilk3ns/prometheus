import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

/**
 * Chromium aborts every request in flight with `net::ERR_NETWORK_CHANGED` when the host's interfaces or addresses change. Starting a container changes them twice on Linux: the bridge and veth
 * appear at once, and their IPv6 link-local addresses become usable only after duplicate address detection (up to about 2 s), when the edge already answers its health check.
 * It hits the page itself or any script on it, so retrying the navigation would not cover it: a browser test waits for a quiet network BEFORE it navigates.
 */
const IF_INET6 = '/proc/net/if_inet6';
const NET_CLASS = '/sys/class/net';

/** Addresses, IPv6 address flags (`tentative` is visible only there) and link states; on a host without /proc the addresses alone. */
export function hostNetworkSnapshot(): string {
  const read = (path: string): string => {
    try {
      return readFileSync(path, 'utf8').trim();
    } catch {
      return 'gone'; // the interface disappeared between the listing and the read: that is itself a change
    }
  };
  const links = existsSync(NET_CLASS)
    ? readdirSync(NET_CLASS)
        .sort()
        .map((name) => `${name}=${read(`${NET_CLASS}/${name}/operstate`)}`)
    : [];
  return JSON.stringify([networkInterfaces(), existsSync(IF_INET6) ? read(IF_INET6) : '', links]);
}

export interface SettleOptions {
  /** no change for this long counts as settled: longer than duplicate address detection */
  readonly quietMs: number;
  readonly pollMs: number;
  readonly deadlineMs: number;
  readonly snapshot: () => string;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}
const DEFAULTS: SettleOptions = {
  quietMs: 3_000,
  pollMs: 100,
  deadlineMs: 30_000,
  snapshot: hostNetworkSnapshot,
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Resolves once the host network has not changed for `quietMs`; fails with the last snapshot when it never does. */
export async function hostNetworkSettled(over: Partial<SettleOptions> = {}): Promise<void> {
  const o = { ...DEFAULTS, ...over };
  const started = o.now();
  let last = o.snapshot();
  let changedAt = started;
  while (o.now() - changedAt < o.quietMs) {
    if (o.now() - started > o.deadlineMs)
      throw new Error(`the host network did not settle in ${String(o.deadlineMs)} ms: ${last}`);
    await o.sleep(o.pollMs);
    const current = o.snapshot();
    if (current !== last) {
      last = current;
      changedAt = o.now();
    }
  }
}
