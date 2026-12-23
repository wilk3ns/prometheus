import { describe, expect, it } from 'vitest';
import { holdOriginOf } from '../src/composition/hold-origin.js';
import { holdPressureHigh, mayHoldSeat } from '../src/modules/commerce/domain/campaign-hold.js';

const originOf = holdOriginOf({
  trustedNatCidrs: [
    ['203.0.113.0', 24],
    ['2001:db8:aa::', 48],
  ],
  ipRef: (address) => `ref(${address})`,
});

describe('[T8-P11][ADR-S-T8-11] the address a campaign hold is counted under', () => {
  it.each([
    undefined,
    '',
    'not-an-address',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '172.16.0.1',
    '192.168.1.1',
    '::1',
    'fd00::1',
    'fe80::1%eth0',
    '::ffff:10.0.0.1',
    // R4-N3: the hex form of an IPv4-mapped private address is the same address (the block list reads the mapped range as IPv4)
    '::ffff:c0a8:0101',
    '0:0:0:0:0:FFFF:0a00:0001',
  ])('%s is unknown (the address cap is skipped)', (ip) => {
    expect(originOf(ip)).toEqual({ ipRef: null, trustedNet: false });
  });

  it('a public IPv4 address counts as itself, also in its mapped form; a trusted network is marked', () => {
    expect(originOf('198.51.100.9')).toEqual({ ipRef: 'ref(198.51.100.9)', trustedNet: false });
    expect(originOf('::ffff:198.51.100.9')).toEqual(originOf('198.51.100.9'));
    expect(originOf('203.0.113.7').trustedNet).toBe(true);
  });

  it('[R4-N3] the hex form of an IPv4-mapped public address counts as that IPv4 address, trusted network included', () => {
    expect(originOf('::ffff:c633:6409')).toEqual(originOf('198.51.100.9'));
    expect(originOf('::ffff:cb00:7107')).toEqual(originOf('203.0.113.7'));
  });

  it('IPv6 is reduced to its /64 before the keyed reference', () => {
    expect(originOf('2001:db8:1:2::1').ipRef).toBe(originOf('2001:db8:1:2:ffff:ffff:ffff:ffff').ipRef);
    expect(originOf('2001:db8:1:3::1').ipRef).not.toBe(originOf('2001:db8:1:2::1').ipRef);
    expect(originOf('2001:db8:aa:1::1').trustedNet).toBe(true);
  });
});

describe('[T8-P11] who may take a campaign seat', () => {
  const origin = { ipRef: 'x', trustedNet: false };
  const standing = (openHoldsFromOrigin: number, hasOtherSeat = false) => ({
    hasOtherSeat,
    openHoldsFromOrigin,
    ownReplaceableSeats: 0,
  });

  it('one seat per buyer; 2 open holds per address, 5 on a trusted network, no address cap when unknown', () => {
    expect(mayHoldSeat(origin, standing(0, true))).toBe(false);
    expect(mayHoldSeat(origin, standing(1))).toBe(true);
    expect(mayHoldSeat(origin, standing(2))).toBe(false);
    expect(mayHoldSeat({ ...origin, trustedNet: true }, standing(4))).toBe(true);
    expect(mayHoldSeat({ ...origin, trustedNet: true }, standing(5))).toBe(false);
    expect(mayHoldSeat({ ipRef: null, trustedNet: false }, standing(99))).toBe(true);
  });

  it('pressure: strictly more than a quarter of the cap', () => {
    expect(holdPressureHigh(12, 50)).toBe(false);
    expect(holdPressureHigh(13, 50)).toBe(true);
  });
});
