import type { PslMatch, PublicSuffixLookup } from './matcher.js';

/**
 * TODO(PSL-VENDOR): DELETE THIS FILE once `public_suffix_list.dat` is vendored and `psl-data.ts` is generated (R3, ARCHITECT-MC2B-PART2-RULINGS).
 *
 * The embedded APPROXIMATION of the list the kernel used before the real one was vendored. It is known to be wrong in the permissive direction
 * (it misses `krakow.pl`, `milano.it`, `agrar.hu`, three-label suffixes, `web.app`, `r2.dev`, ...), so it is only the fallback while the generated lists are empty.
 */
const GENERIC_SECOND_LEVEL: ReadonlySet<string> = new Set([
  'com',
  'net',
  'org',
  'edu',
  'gov',
  'mil',
  'co',
  'ac',
  'info',
  'biz',
  'gen',
  'k12',
  'web',
  'name',
  'tv',
  'av',
  'bel',
  'bbs',
  'dr',
  'kep',
  'pol',
  'tel',
  'priv',
  'tm',
  'sport',
  'city',
]);

export const approximatePublicSuffix: PublicSuffixLookup = (asciiHost): PslMatch => {
  const labels = asciiHost.split('.');
  const [first = '', tld = ''] = labels.slice(-2);
  const twoLabel =
    labels.length >= 2 &&
    tld.length === 2 &&
    (GENERIC_SECOND_LEVEL.has(first) || (tld === 'it' && first.length === 2));
  const size = twoLabel ? 2 : 1;
  const suffix = labels.slice(-size).join('.');
  return {
    suffix,
    section: 'UNLISTED',
    registrable: labels.length > size ? labels.slice(-size - 1).join('.') : null,
  };
};
