/**
 * The Public Suffix List matching algorithm (https://github.com/publicsuffix/list/wiki/Format#algorithm), pure and over the UTS #46 ASCII form of a host:
 *  1. a host is matched against every rule; a rule matches when its labels equal the rightmost labels of the host, `*` standing for any one label;
 *  2. an exception rule (`!city.kobe.jp`) that matches prevails over everything, and the public suffix is the exception minus its leftmost label;
 *  3. otherwise the rule with the most labels prevails; no rule at all means the implicit `*` rule (the last label is the suffix).
 * The ICANN and PRIVATE sections are tracked apart: a suffix that a private party runs (`herokuapp.com`, `blogspot.com`) is shared hosting.
 */
export type PslSection = 'ICANN' | 'PRIVATE';

export interface PslRuleSet {
  /** Rules as they stand in the list, ASCII: `com`, `*.ck`, `!www.ck`. */
  readonly icann: readonly string[];
  readonly private: readonly string[];
}

export interface PslMatch {
  /** The public suffix of the host (the whole host when the host is one). */
  readonly suffix: string;
  /** The section of the prevailing rule; `UNLISTED` = no rule matched and the implicit `*` rule gave the last label. */
  readonly section: PslSection | 'UNLISTED';
  /** The suffix plus one more label, or `null` when the host is itself a public suffix. */
  readonly registrable: string | null;
}

export type PublicSuffixLookup = (asciiHost: string) => PslMatch;

export class PslRuleError extends Error {
  override readonly name = 'PslRuleError';
}

interface Tables {
  readonly exact: Map<string, PslSection>;
  readonly wildcard: Map<string, PslSection>;
  readonly exception: Map<string, PslSection>;
}

function addRule(tables: Tables, rule: string, section: PslSection): void {
  const exception = rule.startsWith('!');
  const body = exception ? rule.slice(1) : rule;
  const wildcard = body.startsWith('*.');
  const name = wildcard ? body.slice(2) : body;
  if (name === '' || name.includes('*') || name.includes('!') || name.startsWith('.') || name.endsWith('.')) {
    throw new PslRuleError(`invalid public suffix rule: ${rule}`);
  }
  if (exception && wildcard) throw new PslRuleError(`an exception rule cannot be a wildcard: ${rule}`);
  const table = exception ? tables.exception : wildcard ? tables.wildcard : tables.exact;
  if (table.has(name)) throw new PslRuleError(`duplicate public suffix rule: ${rule}`);
  table.set(name, section);
}

/** Builds the lookup over a rule set; throws `PslRuleError` for a malformed or duplicate rule (a corrupt list must not load). */
export function createPslMatcher(rules: PslRuleSet): PublicSuffixLookup {
  const tables: Tables = { exact: new Map(), wildcard: new Map(), exception: new Map() };
  for (const r of rules.icann) addRule(tables, r, 'ICANN');
  for (const r of rules.private) addRule(tables, r, 'PRIVATE');

  return (asciiHost) => {
    const labels = asciiHost.split('.');
    const n = labels.length;
    const from = (i: number): string => labels.slice(i).join('.');
    const result = (suffixLabels: number, section: PslMatch['section']): PslMatch => ({
      suffix: from(n - suffixLabels),
      section,
      registrable: n > suffixLabels ? from(n - suffixLabels - 1) : null,
    });

    // an exception rule prevails over every other rule: the suffix is the exception without its leftmost label
    for (let i = 0; i < n; i += 1) {
      const section = tables.exception.get(from(i));
      if (section !== undefined) return result(n - i - 1, section);
    }
    // otherwise the longest matching rule (the smallest start index) prevails
    for (let i = 0; i < n; i += 1) {
      const exact = tables.exact.get(from(i));
      if (exact !== undefined) return result(n - i, exact);
      const wild = i + 1 < n ? tables.wildcard.get(from(i + 1)) : undefined;
      if (wild !== undefined) return result(n - i, wild);
    }
    return result(1, 'UNLISTED');
  };
}
