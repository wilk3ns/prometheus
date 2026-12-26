import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { ConfigError, type DenyCanary } from '@prometheus/config';

/**
 * The curator's own check that it runs BEHIND its egress rules (ENG-T8 ADR-06, P6-6). The rules live in the network namespace of a sidecar (`deploy/images/curator-net`); containers can start in any order,
 * and a sidecar that restarts gets a new namespace. So the process verifies, before it does anything and then again while it serves:
 *
 *  - loopback TCP port 9 is DROPPED (a connect times out). Without the rules nothing listens there and the kernel refuses at once, so anything but a timeout means "not guarded".
 *  - the namespace still has a network. A curator whose sidecar is gone is left in the old namespace with loopback only: closed, but useless until it restarts into the new one.
 *
 * On azure (ADR-S-T8-16) the rules are those of the subnet, so the dropped target is not a loopback port but the deny canaries of the deployment: addresses inside the VNet that answer everyone else.
 */

/** The same port as `GUARD_PORT` of the sidecar's rules (a test compares the two). */
export const GUARD_PORT = 9;
const PROBE_WINDOW_MS = 2_000;
export const WATCH_INTERVAL_MS = 5_000;
/**
 * How long a curator whose namespace lost its network stays (idle, cut off, still behind its rules) before it ends. Docker tries to restart it ONCE: while the sidecar is not running that start fails
 * ("cannot join network namespace of a non running container") and is not repeated, so the exit must wait for a sidecar that crashed or is being restarted to be running again.
 */
export const NETWORK_LOSS_GRACE_MS = 15_000;

export type GuardOutcome = 'DROPPED' | 'REFUSED' | 'CONNECTED' | 'ERROR';

/** One connect. A timeout is judged only after pending socket errors were delivered: a stalled event loop must not turn a refusal into "dropped". */
export function probeConnect(
  { host, port }: DenyCanary,
  windowMs: number = PROBE_WINDOW_MS,
): Promise<GuardOutcome> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let timer: NodeJS.Timeout | undefined = undefined;
    const done = (outcome: GuardOutcome): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    socket.once('connect', () => done('CONNECTED'));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      done(error.code === 'ECONNREFUSED' ? 'REFUSED' : 'ERROR'),
    );
    timer = setTimeout(() => setImmediate(() => done('DROPPED')), windowMs);
  });
}

export const probeGuardPort = (port: number = GUARD_PORT, windowMs?: number): Promise<GuardOutcome> =>
  probeConnect({ host: '127.0.0.1', port }, windowMs);

/** True while the namespace has an interface other than loopback with an address. */
export function hasNetwork(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): boolean {
  return Object.values(interfaces).some((addresses) => addresses?.some((a) => !a.internal) === true);
}

export interface IsolationProbes {
  /** What `guard` connects to, for the refusal text. */
  readonly target: string;
  readonly guard: () => Promise<GuardOutcome>;
  readonly network: () => boolean;
}

const REAL_PROBES: IsolationProbes = {
  target: `loopback port ${String(GUARD_PORT)}`,
  guard: () => probeGuardPort(),
  network: () => hasNetwork(),
};

/** The proof over deny canaries: dropped only when EVERY one of them is, else the first other outcome. An empty list proves nothing and says so. */
export function canaryProbes(
  canaries: readonly DenyCanary[],
  connectTo: (canary: DenyCanary) => Promise<GuardOutcome> = (canary) => probeConnect(canary),
): IsolationProbes {
  return {
    target: 'a deny canary',
    guard: async () => {
      const outcomes = await Promise.all(canaries.map((canary) => connectTo(canary)));
      if (outcomes.length === 0) return 'ERROR';
      return outcomes.find((outcome) => outcome !== 'DROPPED') ?? 'DROPPED';
    },
    network: () => hasNetwork(),
  };
}

/** The start guard: before any secret is read or anything is connected. Fails closed with `EGRESS_RULES_MISSING` (a named boot refusal, exit 2). */
export async function assertEgressIsolated(probes: IsolationProbes = REAL_PROBES): Promise<void> {
  const outcome = await probes.guard();
  if (outcome === 'DROPPED') return;
  throw new ConfigError(
    [
      `EGRESS_RULES_MISSING: ${probes.target} answered ${outcome} instead of being dropped, so the egress rules of this process are not in force`,
    ],
    ['EGRESS_RULES_MISSING'],
  );
}

export interface WatchOptions {
  readonly signal: AbortSignal;
  /** Called once, when isolation can no longer be proved. The production entry ends the process. */
  readonly onBreach: (reason: 'EGRESS_RULES_MISSING' | 'NETWORK_NAMESPACE_LOST') => void;
  readonly intervalMs?: number;
  readonly networkLossGraceMs?: number;
  readonly probes?: IsolationProbes;
}

/** Repeats the two proofs until `signal` aborts: missing rules are reported at once, a network that stays away after the grace. Resolves after a breach was reported or on abort; its timer never keeps the process alive. */
export async function watchIsolation(options: WatchOptions): Promise<void> {
  const { signal, onBreach, intervalMs = WATCH_INTERVAL_MS, probes = REAL_PROBES } = options;
  const graceMs = options.networkLossGraceMs ?? NETWORK_LOSS_GRACE_MS;
  let lostAt: number | undefined;
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, intervalMs);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
      timer.unref();
    });
    if (signal.aborted) return;
    if (probes.network()) lostAt = undefined;
    else if (Date.now() - (lostAt ??= Date.now()) >= graceMs) return onBreach('NETWORK_NAMESPACE_LOST');
    if ((await probes.guard()) !== 'DROPPED') return onBreach('EGRESS_RULES_MISSING');
  }
}
