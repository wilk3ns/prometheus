import { BlockList, isIP } from 'node:net';
import { throttleAddress } from '../http/public-read-throttle.js';
import { UNKNOWN_ORIGIN, type HoldOrigin } from '../modules/commerce/index.js';

/** Addresses that name no one on the public internet (RFC 1918 / 6598 / 4193, loopback, link-local, "this network"). */
const PRIVATE_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
];
const PRIVATE_V6: ReadonlyArray<readonly [string, number]> = [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
];

const family = (address: string) => (isIP(address) === 6 ? ('ipv6' as const) : ('ipv4' as const));

function blockList(cidrs: ReadonlyArray<readonly [string, number]>): BlockList {
  const list = new BlockList();
  for (const [address, prefix] of cidrs) list.addSubnet(address, prefix, family(address));
  return list;
}

const privateAddresses = blockList([...PRIVATE_V4, ...PRIVATE_V6]);

/**
 * Turns the client address of a request (`c.get('clientIp')`, the only source: ARCHITECT-CLIENT-ADDRESS-RULING) into what the campaign's
 * address cap counts (ENG-T8 ADR-S-T8-11 item 5, F-19 / F-20): IPv6 reduced to its /64, then a keyed reference in its own domain; a
 * private, loopback or unreadable address is unknown and the address cap is skipped.
 */
export function holdOriginOf(deps: {
  readonly trustedNatCidrs: ReadonlyArray<readonly [string, number]>;
  readonly ipRef: (address: string) => string;
}): (clientIp: string | undefined) => HoldOrigin {
  const trusted = blockList(deps.trustedNatCidrs);
  return (clientIp) => {
    const address = (clientIp?.split('%')[0] ?? '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
    if (isIP(address) === 0 || privateAddresses.check(address, family(address))) return UNKNOWN_ORIGIN;
    return {
      ipRef: deps.ipRef(throttleAddress(address)),
      trustedNet: trusted.check(address, family(address)),
    };
  };
}
