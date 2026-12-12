import { domainToASCII } from 'node:url';
import { PslRuleError, type PslRuleSet } from './matcher.js';

const MARKERS: Readonly<Record<string, { section: 'icann' | 'private'; begin: boolean }>> = {
  '// ===BEGIN ICANN DOMAINS===': { section: 'icann', begin: true },
  '// ===END ICANN DOMAINS===': { section: 'icann', begin: false },
  '// ===BEGIN PRIVATE DOMAINS===': { section: 'private', begin: true },
  '// ===END PRIVATE DOMAINS===': { section: 'private', begin: false },
};

/** One rule in the UTS #46 ASCII form: each label is converted on its own, `*` stays, a leading `!` stays. */
function toAsciiRule(rule: string): string {
  const exception = rule.startsWith('!');
  const body = exception ? rule.slice(1) : rule;
  const labels = body.split('.').map((label) => {
    if (label === '*') return label;
    const ascii = domainToASCII(label);
    if (ascii === '') throw new PslRuleError(`public suffix rule is not a valid name: ${rule}`);
    return ascii;
  });
  return (exception ? '!' : '') + labels.join('.');
}

/**
 * Reads `public_suffix_list.dat`: a line is read up to its first whitespace, `//` lines and blanks are comments, and the two section markers say which
 * rules are ICANN and which PRIVATE. A rule outside a section, an unbalanced marker or a section that is missing is an error (never a silent skip).
 */
export function parsePublicSuffixList(text: string): PslRuleSet {
  const out: Record<'icann' | 'private', string[]> = { icann: [], private: [] };
  const seen: Record<'icann' | 'private', boolean> = { icann: false, private: false };
  let open: 'icann' | 'private' | undefined;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    const marker = MARKERS[line];
    if (marker !== undefined) {
      if (marker.begin ? open !== undefined : open !== marker.section) {
        throw new PslRuleError(`unbalanced section marker at line ${index + 1}`);
      }
      open = marker.begin ? marker.section : undefined;
      if (marker.begin) seen[marker.section] = true;
      continue;
    }
    if (line === '' || line.startsWith('//')) continue;
    if (open === undefined)
      throw new PslRuleError(`rule outside an ICANN / PRIVATE section at line ${index + 1}`);
    const rule = line.split(/\s/, 1)[0] ?? '';
    out[open].push(toAsciiRule(rule));
  }
  if (open !== undefined) throw new PslRuleError(`section ${open.toUpperCase()} is not closed`);
  if (!seen.icann || !seen.private) throw new PslRuleError('the list lacks its ICANN or its PRIVATE section');
  return out;
}
