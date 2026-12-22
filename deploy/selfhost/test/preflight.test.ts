import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composeFiles } from '../cli/layout.js';
import { composeServices } from '../service-table.mjs';
import { type SelfhostError } from '../cli/errors.js';
import {
  assertMemory,
  assertSubnetsFree,
  measureAvailableMiB,
  measureHeldMiB,
  MEASURED_PEAK_MIB,
  MEMORY_MARGIN_MIB,
  REQUIRED_AVAILABLE_MIB,
  requestedSubnets,
  subnetsOverlap,
} from '../cli/preflight.js';
import { FakeDocker, when } from './support/fake-docker.js';

describe('[T8-P5c] low memory is refused unless the founder accepts it (SELFHOST_MEMORY_LOW)', () => {
  it('control: enough memory passes; too little is refused with the numbers and the way out', () => {
    expect(() => assertMemory(REQUIRED_AVAILABLE_MIB, false, () => undefined)).not.toThrow();
    let refusal: unknown;
    try {
      assertMemory(900, false, () => undefined);
    } catch (error) {
      refusal = error;
    }
    const error = refusal as SelfhostError;
    expect(error.code).toBe('SELFHOST_MEMORY_LOW');
    expect(error.status).toBe(3);
    expect(error.sentence).toContain('900 MiB');
    expect(error.nextStep).toContain('--accept-low-memory');
  });

  it('--accept-low-memory continues with a warning; an unreadable measurement continues and says so', () => {
    const said: string[] = [];
    assertMemory(900, true, (line) => said.push(line));
    assertMemory(undefined, false, (line) => said.push(line));
    expect(said[0]).toContain('continuing because --accept-low-memory');
    expect(said[1]).toContain('Could not measure');
  });

  it('reads MemAvailable from a throwaway container (kB to MiB)', async () => {
    const docker = new FakeDocker([when(['run'], { stdout: 'MemAvailable:   11692756 kB\n' })]);
    expect(await measureAvailableMiB(docker, 'node:test')).toBe(11_418);
    expect(
      await measureAvailableMiB(new FakeDocker([when(['run'], { code: 1 })]), 'node:test'),
    ).toBeUndefined();
  });
});

/** `mem_limit` of every service of the compose files, in MiB, by service. */
function limits(): Map<string, number> {
  const out = new Map<string, number>();
  for (const file of composeFiles('rehearsal')) {
    let service = '';
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      service = /^ {2}([a-z][a-z0-9-]*):$/.exec(line)?.[1] ?? service;
      const limit = /^ {4}mem_limit: (\d+)m$/.exec(line)?.[1];
      if (limit !== undefined) out.set(service, Number(limit));
    }
  }
  return out;
}

describe('[T8-P6-7] the memory the stack needs comes from the measured peaks of the whole table', () => {
  const services = composeServices('rehearsal');

  it('has a measured peak for every service of the table and for no other', () => {
    expect(Object.keys(MEASURED_PEAK_MIB).sort()).toEqual([...services].sort());
  });

  it('no measured peak is above the limit of its service', () => {
    for (const service of services)
      expect(MEASURED_PEAK_MIB[service], service).toBeLessThanOrEqual(limits().get(service) ?? 0);
  });

  it('the figure is the sum of the peaks plus the margin, rounded up to 256 MiB, and below the sum of the limits', () => {
    const sum = services.reduce((total, service) => total + (MEASURED_PEAK_MIB[service] ?? 0), 0);
    expect(sum).toBe(3573);
    expect(MEMORY_MARGIN_MIB).toBe(1024);
    expect(REQUIRED_AVAILABLE_MIB).toBe(4608);
    expect(REQUIRED_AVAILABLE_MIB).toBeGreaterThanOrEqual(sum + MEMORY_MARGIN_MIB);
    const total = services.reduce((n, service) => n + (limits().get(service) ?? 0), 0);
    expect(total).toBe(11_136);
    expect(REQUIRED_AVAILABLE_MIB).toBeLessThan(total);
  });

  it('counts what the deployment’s own containers already hold (a second up of a running stack)', async () => {
    const docker = new FakeDocker([
      when(['ps'], { stdout: 'a\nb\n' }),
      when(['stats'], { stdout: '1.5GiB / 15GiB\n512MiB / 1GiB\n' }),
    ]);
    expect(await measureHeldMiB(docker, 'p')).toBe(2048);
    expect(await measureHeldMiB(new FakeDocker(), 'p')).toBe(0);
  });
});

describe("[T8-P5c] the stack's fixed subnets must not overlap another Docker network", () => {
  it('overlap arithmetic', () => {
    expect(subnetsOverlap('172.29.40.0/24', '172.29.40.0/24')).toBe(true);
    expect(subnetsOverlap('172.29.40.0/24', '172.29.0.0/16')).toBe(true);
    expect(subnetsOverlap('172.29.40.0/24', '172.29.41.0/24')).toBe(false);
    expect(subnetsOverlap('172.29.40.0/24', '10.0.0.0/8')).toBe(false);
  });

  it('control: an overlapping network is refused naming both, and the setting that moves it', () => {
    const requested = requestedSubnets({
      networks: { data: { ipam: { config: [{ subnet: '172.29.40.0/24' }] } }, core_out: {} },
    });
    expect(requested).toEqual([{ network: 'data', subnet: '172.29.40.0/24' }]);
    expect(() => assertSubnetsFree(requested, [{ name: 'other', subnet: '172.29.41.0/24' }])).not.toThrow();
    let refusal: unknown;
    try {
      assertSubnetsFree(requested, [{ name: 'other_default', subnet: '172.29.0.0/16' }]);
    } catch (error) {
      refusal = error;
    }
    expect((refusal as SelfhostError).code).toBe('SUBNET_IN_USE');
    expect((refusal as SelfhostError).sentence).toContain('other_default');
  });
});
