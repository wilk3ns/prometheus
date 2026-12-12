import { readFileSync } from 'node:fs';

/**
 * The IANA root-zone TLD list, pinned: `data/tlds-20261209.txt` (https://data.iana.org/TLD/tlds-alpha-by-domain.txt, version 2026120900,
 * refreshed manually). A bare `word.word` counts as a domain only when its last label is in this list, so prose such as "e.g." or "3.5"
 * is not mistaken for a host while every real TLD (and every punycode IDN TLD) is.
 */
const SNAPSHOT = 'tlds-20261209.txt';

export const PINNED_TLDS: ReadonlySet<string> = new Set(
  readFileSync(new URL(`../data/${SNAPSHOT}`, import.meta.url), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line !== '' && !line.startsWith('#')),
);
