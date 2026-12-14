import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ADMIN_ROUTES } from '../../src/modules/admin/domain/permissions.js';

/**
 * [R7 H-2][docs/06 PII minimisation] a request URI reaches access logs and proxies, so no back-office READ takes a personal selector (a name, an e-mail, a phone, a free search term) in its
 * URL. The query schemas of the admin read routes (a `...Query` strict object in `modules/admin/http` or in the contracts' `admin-reads.ts`) name none of the banned keys; a personal selector
 * is a POST body on a row that says `readBody`. The edge's log filter drops the query string of `/api/v1/admin/*` as defence in depth (`edge-matrix.test.ts`).
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const BANNED = new Set([
  'q',
  'query',
  'search',
  'term',
  'email',
  'personal_email',
  'name',
  'full_name',
  'phone',
  'dob',
  'passport',
]);

/** Schemas whose `q` is not about a person: the Wiki node search runs over node KEYS of the knowledge base (universities, cities), never over a student. */
const NOT_PERSONAL = new Set(['NodesQuery']);

/** The keys of every `const XQuery = z.strictObject({...})` / `z.object({...})` of a source text. */
export function queryKeys(source: string): { schema: string; key: string }[] {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.ES2023, true);
  const out: { schema: string; key: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /Query$/.test(node.name.text) &&
      node.initializer !== undefined
    ) {
      const find = (n: ts.Node): void => {
        if (ts.isObjectLiteralExpression(n) && n.parent !== undefined && ts.isCallExpression(n.parent)) {
          for (const p of n.properties)
            if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))
              out.push({ schema: (node.name as ts.Identifier).text, key: p.name.text });
        }
        ts.forEachChild(n, find);
      };
      find(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const sources = (): string[] => {
  const dir = resolve(HERE, '../../src/modules/admin/http');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => join(dir, f));
  files.push(resolve(HERE, '../../../../packages/contracts/src/admin-reads.ts'));
  return files.map((f) => readFileSync(f, 'utf8'));
};

describe('[R7 H-2] no back-office read carries a personal selector in its URL', () => {
  it('no admin read query schema names a banned key (there is at least one schema to check)', () => {
    const all = sources().flatMap(queryKeys);
    expect(all.length).toBeGreaterThan(10);
    expect(all.filter((k) => BANNED.has(k.key) && !NOT_PERSONAL.has(k.schema))).toEqual([]);
  });

  it('control: the scan finds a banned key in a schema that has one, and ignores a body schema', () => {
    const bad = queryKeys('const PeopleQuery = z.strictObject({ q: z.string(), limit: z.number() });');
    expect(bad.map((k) => k.key)).toEqual(['q', 'limit']);
    expect(queryKeys('const SearchBody = z.strictObject({ q: z.string() });')).toEqual([]);
  });

  it('every read that takes a body is a POST row with readBody, and the search of the directory is one of them', () => {
    const bodyReads = ADMIN_ROUTES.filter((r) => r.kind === 'READ' && 'readBody' in r);
    expect(bodyReads.map((r) => r.id)).toContain('APPLICANTS_SEARCH');
    for (const r of bodyReads) expect(r.method).toBe('POST');
    for (const r of ADMIN_ROUTES.filter((x) => x.kind === 'READ' && x.method !== 'GET'))
      expect('readBody' in r, r.id).toBe(true);
  });
});
