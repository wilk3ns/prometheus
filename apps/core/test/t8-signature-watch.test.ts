// T8 P6-4: the alert on the age of the malware signatures (P2 after 3 days, P1 after 7), one ticket per cooldown, closed by fresh signatures.
import type { RateLimitPort, ScannerStatusPort } from '@prometheus/infra-ports';
import { describe, expect, it } from 'vitest';
import { SignatureWatch, type IncidentSinkPort } from '../src/modules/ops/index.js';

const NOW = new Date('2026-12-22T12:00:00Z');

function watch(ageDays: number | undefined) {
  const raised: unknown[] = [];
  const resolved: unknown[] = [];
  let claimed = false;
  const scanner: ScannerStatusPort = {
    signatureDatabase: () =>
      Promise.resolve(
        ageDays === undefined
          ? undefined
          : { version: 28196, builtAt: new Date(NOW.getTime() - ageDays * 86_400_000) },
      ),
  };
  const incidents = {
    raise: (incident: unknown) => Promise.resolve(void raised.push(incident)),
    resolve: (key: unknown) => Promise.resolve(void resolved.push(key)),
  } as unknown as IncidentSinkPort;
  const rateLimit = {
    startCooldown: () => Promise.resolve(!claimed && (claimed = true)),
  } as unknown as RateLimitPort;
  const job = new SignatureWatch({ scanner, incidents, rateLimit, now: () => NOW });
  return { job, raised, resolved };
}

describe('[ADR-07] signature age alert', () => {
  it('older than 3 days raises P2, older than 7 raises P1', async () => {
    const warn = watch(4);
    await warn.job.run();
    expect(warn.raised).toMatchObject([{ priority: 'P2', category: 'SCANNER_SIGNATURES_STALE' }]);
    const page = watch(23);
    expect(await page.job.run()).toEqual({ signatureAgeDays: 23 });
    expect(page.raised).toMatchObject([{ priority: 'P1', summary: { databaseVersion: 28196, ageDays: 23 } }]);
  });

  it('a second run inside the cooldown raises nothing more', async () => {
    const page = watch(23);
    await page.job.run();
    await page.job.run();
    expect(page.raised).toHaveLength(1);
  });

  it('CONTROL: fresh signatures raise nothing and close both levels; an unknown age does neither', async () => {
    const fresh = watch(1);
    await fresh.job.run();
    expect(fresh.raised).toEqual([]);
    expect(fresh.resolved).toHaveLength(2);
    const unknown = watch(undefined);
    expect(await unknown.job.run()).toEqual({});
    expect([...unknown.raised, ...unknown.resolved]).toEqual([]);
  });
});
