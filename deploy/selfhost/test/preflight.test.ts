import { describe, expect, it } from 'vitest';
import { type SelfhostError } from '../cli/errors.js';
import {
  assertMemory,
  assertSubnetsFree,
  measureAvailableMiB,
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
