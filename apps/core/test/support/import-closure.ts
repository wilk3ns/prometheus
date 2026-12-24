import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
/** Where the ops-api process starts loading its code. */
export const OPS_API_ENTRIES = ['composition/ops-api.ts', 'http/ops-app.ts', 'ops-server-prod.ts'];

/** The files a process loads from `entries`: relative imports and re-exports, without those that are types only. */
export function closure(
  entries: readonly string[],
  read: (file: string) => string | undefined,
): Map<string, string> {
  const seen = new Map<string, string>();
  const queue = [...entries];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    const source = seen.has(file) ? undefined : read(file);
    if (source === undefined) continue;
    seen.set(file, source);
    for (const s of ts.createSourceFile(file, source, ts.ScriptTarget.Latest).statements) {
      const typeOnly = ts.isImportDeclaration(s)
        ? s.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        : ts.isExportDeclaration(s) && s.isTypeOnly;
      if (typeOnly || !(ts.isImportDeclaration(s) || ts.isExportDeclaration(s))) continue;
      const spec = s.moduleSpecifier;
      if (spec !== undefined && ts.isStringLiteral(spec) && spec.text.startsWith('.'))
        queue.push(join(dirname(file), spec.text).replaceAll('\\', '/').replace(/\.js$/, '.ts'));
    }
  }
  return seen;
}

/** A file of `apps/core/src`; `undefined` when there is none. */
export const readSource = (file: string): string | undefined => {
  const path = join(SRC, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
};
