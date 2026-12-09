import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COUNSELOR_TOOLS } from '../src/modules/counselor/index.js';

const MODULE = join(import.meta.dirname, '../src/modules/counselor');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
const read = (path: string): string => readFileSync(path, 'utf8');

const keysDeep = (value: unknown): string[] =>
  typeof value !== 'object' || value === null
    ? []
    : Object.entries(value).flatMap(([k, v]) => [k, ...keysDeep(v)]);

/**
 * [T6-M-B1][TC-19 F-12.2, F-29][guardrails: zero-IDOR, read-only tools, Wiki single writer] CI fitness checks of the counselor's tools. Each has a
 * failing control: the same check, run on a schema or a statement that breaks the rule, must flag it.
 */
describe('[T6-M-B1] counselor tools: no applicant id in any schema, no writer in a read-only adapter', () => {
  const FORBIDDEN_KEYS = /applicant|user_id|account|student_id|email|phone/i;

  it('no tool JSON Schema names an applicant (or any person identifier): the server binds the principal', () => {
    expect(COUNSELOR_TOOLS.map((t) => t.name)).toEqual([
      'get_applicant_overview',
      'get_my_applications_and_checklist',
      'get_wiki_slice_cards',
    ]);
    for (const tool of COUNSELOR_TOOLS) {
      expect(
        keysDeep(tool.inputSchema).filter((k) => FORBIDDEN_KEYS.test(k)),
        tool.name,
      ).toEqual([]);
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it('CONTROL: the same check flags a schema that takes an applicant_id', () => {
    const bad = { type: 'object', properties: { applicant_id: { type: 'string' } } };
    expect(keysDeep(bad).filter((k) => FORBIDDEN_KEYS.test(k))).toEqual(['applicant_id']);
  });

  const WRITE =
    /\b(INSERT\s+INTO|UPDATE\s+[a-z_."]+\s+SET|DELETE\s+FROM|TRUNCATE|\.insertInto\(|\.updateTable\(|\.deleteFrom\()/i;
  const readOnly = [
    'infra/kysely-counselor-facts.ts',
    'infra/kysely-slice-cards.ts',
    'infra/counselor-gate.ts',
  ];

  it.each(readOnly)('%s contains no write statement', (file) => {
    expect(read(join(MODULE, file))).not.toMatch(WRITE);
  });

  it('CONTROL: the write pattern does flag an INSERT, an UPDATE and a Kysely insertInto', () => {
    for (const sample of [
      'INSERT INTO wiki.x (a) VALUES (1)',
      'UPDATE wiki.x SET a = 1',
      "db.insertInto('wiki.x')",
    ])
      expect(sample).toMatch(WRITE);
  });

  it('the conversation store writes only msg.conversation_* and econ.counselor_usage', () => {
    const source = read(join(MODULE, 'infra/kysely-counselor-store.ts'));
    const targets = [...source.matchAll(/(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+\.[a-z_]+)/gi)].map(
      (m) => m[1],
    );
    expect([...new Set(targets)].sort()).toEqual([
      'econ.counselor_usage',
      'msg.conversation_message',
      'msg.conversation_thread',
    ]);
  });

  it('the Wiki is read only under the wiki_reader role, never through the application role', () => {
    const cards = read(join(MODULE, 'infra/kysely-slice-cards.ts'));
    expect(cards).toContain('SET LOCAL ROLE wiki_reader');
    expect(cards).not.toMatch(/(FROM|JOIN)\s+(identity|apps|commerce|msg)\./i);
  });

  it('nothing in the module imports a writer repository, the Wiki curator or another module', () => {
    for (const file of files(MODULE)) {
      const imports = [...read(file).matchAll(/from\s+'([^']+)'/g)].map((m) => m[1] ?? '');
      for (const spec of imports) {
        expect(spec, `${file}: ${spec}`).not.toMatch(/wiki-curator|\*Writer|-writer|repository/i);
        // outside the module: the shared HTTP context and the ops incident port, nothing else
        if (spec.startsWith('../../'))
          expect(spec, `${file}: ${spec}`).toMatch(
            /^(\.\.\/){2}ops\/index\.js$|^(\.\.\/){3}http\/(body|context)\.js$/,
          );
      }
    }
  });
});
