/**
 * The two read-boundary rules of the studio's data model, as pure checks over a file's text (the fitness tests run them over the tree AND over fixtures
 * that violate them, so a rule that could never fail is caught):
 *
 *  - `report_json` (architect M-C1 C1 C2a-9): the vault says what a document says. Outside `modules/vault/` no source file may name the column: it reads
 *    the fact views (`vault.document_checklist_facts_v`, `vault.document_issue_facts_v`, `vault.prior_degree_facts_v`).
 *  - the k >= 5 readers (reviewer M-5, architect M-C2 C2 section 6): under `modules/admin/` only a file named `*-full-reader.ts` may name a raw telemetry
 *    materialised view (`tel.mv_*`) or `fb.ai_feedback_event` (FULL disclosure: the observatory for S/O, the Looking Glass stream and replay); a file named
 *    `*-k5-reader.ts` may name only `_k5` views; every other admin file names neither. The ops-api login keeps raw SELECT (FULL disclosure runs on it),
 *    so this rule IS the discipline, enforced where a database revoke could not.
 */

/** The text with its comments removed (a mention in a comment is not a read). Strings keep their content: a `//` inside one is not a comment. */
export function stripComments(src: string): string {
  let out = '';
  let i = 0;
  let quote: string | undefined;
  while (i < src.length) {
    const c = src[i] ?? '';
    const n = src[i + 1] ?? '';
    if (quote !== undefined) {
      out += c;
      if (c === '\\') {
        out += n;
        i += 2;
        continue;
      }
      if (c === quote) quote = undefined;
      i += 1;
    } else if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
    } else {
      if (c === "'" || c === '"' || c === '`') quote = c;
      out += c;
      i += 1;
    }
  }
  return out;
}

export const namesReportJson = (src: string): boolean => /report_json/.test(stripComments(src));

export type ReaderKind = 'FULL' | 'K5' | 'NONE';

export const readerKindOf = (fileName: string): ReaderKind =>
  fileName.endsWith('-full-reader.ts') ? 'FULL' : fileName.endsWith('-k5-reader.ts') ? 'K5' : 'NONE';

/** The problems of one admin-module file (empty = it respects the boundary). */
export function readerViolations(fileName: string, src: string): string[] {
  const code = stripComments(src);
  const kind = readerKindOf(fileName);
  const problems: string[] = [];
  const raw = [...code.matchAll(/\btel\.mv_\w+|\bfb\.ai_feedback_event\b/g)].map((m) => m[0]);
  if (kind !== 'FULL' && raw.length > 0)
    problems.push(
      `${fileName}: names a raw read (${[...new Set(raw)].join(', ')}) but is not a *-full-reader.ts`,
    );
  if (kind === 'K5') {
    const views = [...code.matchAll(/\b(?:tel|fb)\.\w+/g)].map((m) => m[0]).filter((v) => !raw.includes(v));
    for (const v of new Set(views))
      if (!v.endsWith('_k5')) problems.push(`${fileName}: a k5 reader names ${v}, which is not a _k5 view`);
  }
  return problems;
}
