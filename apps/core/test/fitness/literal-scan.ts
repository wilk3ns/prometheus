/**
 * A small TypeScript lexer for the fitness tests: it yields the string / template literals (comments are skipped, `${...}` is lexed as code,
 * nested templates included) and the argument text of every `adminCleanupTx(...)` call. Line-by-line grep cannot see a statement that a
 * multi-line template spreads over several lines, and a mention in a comment is not a statement.
 */
export interface Hit {
  readonly text: string;
  readonly line: number;
}

export interface Scan {
  readonly literals: readonly Hit[];
  readonly cleanupCalls: readonly Hit[];
}

type Ctx =
  | {
      readonly kind: 'code';
      braces: number;
      readonly parens: Array<{ readonly start: number; depth: number }>;
    }
  | { readonly kind: 'template'; readonly start: number; text: string };

const isIdent = (c: string | undefined): boolean => c !== undefined && /[\w$]/.test(c);

export function scan(src: string): Scan {
  const literals: Hit[] = [];
  const cleanupCalls: Hit[] = [];
  const lineAt = (i: number): number => src.slice(0, i).split('\n').length;
  const stack: Ctx[] = [{ kind: 'code', braces: 0, parens: [] }];
  let i = 0;
  while (i < src.length) {
    const top = stack[stack.length - 1];
    if (top === undefined) break;
    const c = src[i] ?? '';
    if (top.kind === 'template') {
      if (c === '\\') {
        top.text += src.slice(i, i + 2);
        i += 2;
      } else if (c === '`') {
        literals.push({ text: top.text, line: lineAt(top.start) });
        stack.pop();
        i += 1;
      } else if (c === '$' && src[i + 1] === '{') {
        stack.push({ kind: 'code', braces: 0, parens: [] });
        i += 2;
      } else {
        top.text += c;
        i += 1;
      }
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      literals.push({ text: src.slice(i + 1, j), line: lineAt(i) });
      i = j + 1;
    } else if (c === '`') {
      stack.push({ kind: 'template', start: i, text: '' });
      i += 1;
    } else if (c === '{') {
      top.braces += 1;
      i += 1;
    } else if (c === '}') {
      if (top.braces === 0 && stack.length > 1) stack.pop();
      else top.braces -= 1;
      i += 1;
    } else if (c === '(') {
      if (
        src.startsWith('adminCleanupTx(', i - 'adminCleanupTx'.length) &&
        !isIdent(src[i - 'adminCleanupTx'.length - 1])
      )
        top.parens.push({ start: i - 'adminCleanupTx'.length, depth: 0 });
      for (const p of top.parens) p.depth += 1;
      i += 1;
    } else if (c === ')') {
      for (const p of top.parens) p.depth -= 1;
      while (top.parens.length > 0 && top.parens[top.parens.length - 1]?.depth === 0) {
        const done = top.parens.pop();
        if (done !== undefined && !/function\s+$/.test(src.slice(Math.max(0, done.start - 12), done.start)))
          cleanupCalls.push({ text: src.slice(done.start, i + 1), line: lineAt(done.start) });
      }
      i += 1;
    } else i += 1;
  }
  return { literals, cleanupCalls };
}

const LOOSENING = /DISABLE TRIGGER|session_replication_role/i;
const REFUND_TABLES = /settlement_obligation|refund_approval_request/i;

/** The statements of a file that loosen a trigger (or the replication role, or `adminCleanupTx`) and touch a refund table. */
export function refundLooseningHits(src: string): readonly Hit[] {
  const { literals, cleanupCalls } = scan(src);
  return [
    ...literals.filter((l) => LOOSENING.test(l.text) && REFUND_TABLES.test(l.text)),
    ...cleanupCalls.filter((c) => REFUND_TABLES.test(c.text)),
  ];
}
