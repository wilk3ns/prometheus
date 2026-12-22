// [ENG-T8 C31, ADR-06] the curator's own proof that it runs behind its egress rules. What a loaded rule file does to the probe is proved in containers (deploy/selfhost/test/curator-egress.docker.test.ts).
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  assertEgressIsolated,
  hasNetwork,
  probeGuardPort,
  watchIsolation,
  type GuardOutcome,
  type IsolationProbes,
} from '../src/ops/egress-isolation.js';

const probes = (guard: GuardOutcome, network = true): IsolationProbes => ({
  guard: () => Promise.resolve(guard),
  network: () => network,
});

describe('[ENG-T8 C31] the start guard', () => {
  it('a port with no listener is refused at once and a listening one connects: neither is "dropped"', async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    expect(await probeGuardPort(port)).toBe('CONNECTED');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await probeGuardPort(port, 5_000)).toBe('REFUSED');
  });

  it('passes only on a dropped connect; every other outcome is the named refusal (fail closed)', async () => {
    await expect(assertEgressIsolated(probes('DROPPED'))).resolves.toBeUndefined();
    for (const outcome of ['REFUSED', 'CONNECTED', 'ERROR'] as const)
      await expect(assertEgressIsolated(probes(outcome))).rejects.toMatchObject({
        codes: ['EGRESS_RULES_MISSING'],
      });
  });

  it('loopback alone is not a network', () => {
    const address = (internal: boolean) =>
      ({ address: '10.0.0.2', netmask: '', family: 'IPv4', mac: '', cidr: null, internal }) as const;
    expect(hasNetwork({ lo: [address(true)] })).toBe(false);
    expect(hasNetwork({})).toBe(false);
    expect(hasNetwork({ lo: [address(true)], eth0: [address(false)] })).toBe(true);
  });

  it('a lost network ends it only after the grace (a restarting sidecar must be running when the restart comes); a network that returns starts the grace again', async () => {
    const reasons: string[] = [];
    const stop = new AbortController();
    let up = false;
    const watch = watchIsolation({
      signal: stop.signal,
      intervalMs: 5,
      networkLossGraceMs: 200,
      probes: { guard: () => Promise.resolve('DROPPED'), network: () => up },
      onBreach: (reason) => reasons.push(reason),
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(reasons).toEqual([]);
    up = true;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(reasons).toEqual([]);
    up = false;
    await watch;
    expect(reasons).toEqual(['NETWORK_NAMESPACE_LOST']);
    stop.abort();
  });

  it('the watch reports each loss once and ends; while both proofs hold it says nothing', async () => {
    const reasons: string[] = [];
    const run = (p: IsolationProbes, signal: AbortSignal) =>
      watchIsolation({
        signal,
        probes: p,
        intervalMs: 5,
        networkLossGraceMs: 30,
        onBreach: (reason) => reasons.push(reason),
      });
    await run(probes('REFUSED'), new AbortController().signal);
    await run(probes('DROPPED', false), new AbortController().signal);
    expect(reasons).toEqual(['EGRESS_RULES_MISSING', 'NETWORK_NAMESPACE_LOST']);
    const stop = new AbortController();
    const quiet = run(probes('DROPPED'), stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 40));
    stop.abort();
    await quiet;
    expect(reasons).toHaveLength(2);
  });
});
