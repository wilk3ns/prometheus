// [ENG-T8 C31, ADR-06] the curator's own proof that it runs behind its egress rules. What a loaded rule file does to the probe is proved in containers (deploy/selfhost/test/curator-egress.docker.test.ts).
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { DenyCanary } from '@prometheus/config';
import {
  assertEgressIsolated,
  canaryProbes,
  hasNetwork,
  probeGuardPort,
  watchIsolation,
  type GuardOutcome,
  type IsolationProbes,
} from '../src/ops/egress-isolation.js';

const probes = (guard: GuardOutcome, network = true): IsolationProbes => ({
  target: 'the guard',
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
      probes: { target: 'the guard', guard: () => Promise.resolve('DROPPED'), network: () => up },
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

describe('[ADR-S-T8-16] the deny canaries of azure', () => {
  const A: DenyCanary = { host: '10.40.0.10', port: 443 };
  const B: DenyCanary = { host: '10.40.8.5', port: 443 };
  const over = (first: GuardOutcome, second: GuardOutcome) =>
    canaryProbes([A, B], (canary) => Promise.resolve(canary === A ? first : second));

  it.each<[GuardOutcome, GuardOutcome, GuardOutcome]>([
    ['DROPPED', 'DROPPED', 'DROPPED'],
    ['CONNECTED', 'DROPPED', 'CONNECTED'],
    ['DROPPED', 'CONNECTED', 'CONNECTED'],
    ['DROPPED', 'REFUSED', 'REFUSED'],
    ['ERROR', 'DROPPED', 'ERROR'],
  ])('%s and %s are together %s, and only DROPPED starts the process', async (first, second, outcome) => {
    expect(await over(first, second).guard()).toBe(outcome);
    const start = assertEgressIsolated(over(first, second));
    if (outcome === 'DROPPED') await expect(start).resolves.toBeUndefined();
    else await expect(start).rejects.toMatchObject({ codes: ['EGRESS_RULES_MISSING'] });
  });

  it('no canary at all proves nothing', async () => {
    await expect(assertEgressIsolated(canaryProbes([]))).rejects.toMatchObject({
      codes: ['EGRESS_RULES_MISSING'],
    });
  });

  it('CONTROL over real sockets: a canary that answers is a missing rule', async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const refusal = await assertEgressIsolated(canaryProbes([{ host: '127.0.0.1', port }])).catch(
      (e: unknown) => e,
    );
    expect(String(refusal)).toContain('a deny canary answered CONNECTED');
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('a rule that disappears while the process serves is one breach', async () => {
    let answer: GuardOutcome = 'DROPPED';
    const reasons: string[] = [];
    const watch = watchIsolation({
      signal: new AbortController().signal,
      intervalMs: 5,
      probes: canaryProbes([A, B], () => Promise.resolve(answer)),
      onBreach: (reason) => reasons.push(reason),
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(reasons).toEqual([]);
    answer = 'CONNECTED';
    await watch;
    expect(reasons).toEqual(['EGRESS_RULES_MISSING']);
  });
});
