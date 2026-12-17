import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * [reviewer R3 M-6] `rowLocks` defaults to `directRowLocks`, so an ops-plane adapter that forgets the argument compiles and fails with 42501 only if an IT drives that route. This fitness test
 * moves the failure to the lint stage: in every file of the ops plane (`modules/*\/infra/admin/**` and any file that names `definerRowLocks`) EVERY call of a row-lock helper passes the
 * `rowLocks` argument, and that argument is `definerRowLocks` (or a parameter named `rowLocks` that the file's own caller supplies). The reverse holds too: nothing outside the ops plane
 * may name `definerRowLocks`, so the core's checkout, pay and settle paths keep sending the direct statements the baselines pin.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SRC = join(ROOT, 'apps/core/src');

/** The helper and the zero-based position of its `rowLocks` parameter. */
export const LOCK_HELPERS: Readonly<Record<string, number>> = {
  lockApplicant: 2,
  lockOrder: 2,
  lockApplicantAndOrder: 2,
  lockScope: 4,
  lockApplicantsAsc: 2,
  lockOrdersAsc: 2,
};

export interface LockCallProblem {
  readonly helper: string;
  readonly line: number;
  readonly problem: 'ARGUMENT_MISSING' | 'NOT_DEFINER_LOCKS';
}

export function lockCallProblems(source: string): LockCallProblem[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const out: LockCallProblem[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const helper = node.expression.text;
      const position = LOCK_HELPERS[helper];
      if (position !== undefined) {
        const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const arg = node.arguments[position];
        if (arg === undefined) out.push({ helper, line, problem: 'ARGUMENT_MISSING' });
        else if (!(ts.isIdentifier(arg) && (arg.text === 'definerRowLocks' || arg.text === 'rowLocks')))
          out.push({ helper, line, problem: 'NOT_DEFINER_LOCKS' });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.ts')) out.push(p);
  }
  return out;
};
const rel = (p: string): string => relative(ROOT, p).split(sep).join('/');

const files = walk(SRC).map((path) => ({ path: rel(path), text: readFileSync(path, 'utf8') }));
const isOpsPlane = (f: { path: string; text: string }): boolean =>
  /^apps\/core\/src\/modules\/[^/]+\/infra\/admin\//.test(f.path) || f.text.includes('definerRowLocks');
const OWNER = 'apps/core/src/modules/commerce/infra/row-locks.ts';

describe('[R3 M-6] every ops-plane row lock passes the definer implementation', () => {
  const ops = files.filter((f) => isOpsPlane(f) && f.path !== OWNER);

  it('the scan sees the ops plane (not vacuous): the four commerce adapters that lock rows are in it', () => {
    const calling = ops.filter((f) =>
      Object.keys(LOCK_HELPERS).some((h) => new RegExp(`\\b${h}\\(`).test(f.text)),
    );
    expect(calling.map((f) => f.path.split('/').pop())).toEqual(
      expect.arrayContaining([
        'dispute-unlock.ts',
        'manual-refund.ts',
        'settlement-admin.ts',
        'sibling-hold.ts',
      ]),
    );
  });

  it('no ops-plane file calls a row-lock helper without the rowLocks argument or with anything else', () => {
    const problems = ops.flatMap((f) =>
      lockCallProblems(f.text).map((p) => `${f.path}:${String(p.line)} ${p.helper} ${p.problem}`),
    );
    expect(problems).toEqual([]);
  });

  it('nothing outside the ops plane names definerRowLocks (the core paths stay on the direct statements)', () => {
    const leaks = files
      .filter((f) => f.text.includes('definerRowLocks'))
      .map((f) => f.path)
      .filter((p) => p !== OWNER && !p.includes('/infra/admin/'));
    expect(leaks).toEqual([]);
  });
});

describe('[R3 M-6] the scan can FAIL', () => {
  it('on the real manual-refund adapter with its argument removed', () => {
    const real = readFileSync(join(SRC, 'modules/commerce/infra/admin/manual-refund.ts'), 'utf8');
    expect(lockCallProblems(real)).toEqual([]);
    const broken = real.replace(/,\s*definerRowLocks/g, '');
    expect(broken).not.toBe(real);
    expect(lockCallProblems(broken).length).toBeGreaterThan(0);
  });

  it('a missing argument is reported for each helper, at the position of its own parameter', () => {
    const src = `async function f(trx: T) {
  await lockApplicant(trx, a);
  await lockOrder(trx, o);
  await lockApplicantAndOrder(trx, o);
  await lockScope(trx, [], [], () => undefined);
  await lockApplicantsAsc(trx, ids);
  await lockOrdersAsc(trx, ids);
}`;
    expect(lockCallProblems(src).map((p) => `${p.helper}:${p.problem}`)).toEqual([
      'lockApplicant:ARGUMENT_MISSING',
      'lockOrder:ARGUMENT_MISSING',
      'lockApplicantAndOrder:ARGUMENT_MISSING',
      'lockScope:ARGUMENT_MISSING',
      'lockApplicantsAsc:ARGUMENT_MISSING',
      'lockOrdersAsc:ARGUMENT_MISSING',
    ]);
  });

  it('passing directRowLocks (or anything but the definer set) is reported; the right argument passes', () => {
    expect(lockCallProblems('await lockOrder(trx, o, directRowLocks);').map((p) => p.problem)).toEqual([
      'NOT_DEFINER_LOCKS',
    ]);
    expect(lockCallProblems('await lockOrder(trx, o, definerRowLocks);')).toEqual([]);
    expect(lockCallProblems('await lockScope(trx, a, b, () => undefined, definerRowLocks);')).toEqual([]);
    expect(lockCallProblems('await lockApplicant(trx, a, rowLocks);')).toEqual([]);
  });
});
