import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * [ENG-T8 P8a follow-up] a plpgsql body is checked by the server only when it RUNS: a function that no integration test ever executes can ship a body that cannot (0036 shipped
 * `pg_catalog.coalesce(`, which is no function, and `db:verify` passed). The image has no plpgsql_check, so the rule is structural: every function created by migration 0034 or later is
 * executed by at least one integration test. A plain function must be CALLED (`name(`) by an `.it.ts`; a trigger function is executed by the trigger bound to it, so the test must name
 * that trigger. A function with no such test fails here, by name. A mention is not an execution: comments and the titles of `describe` / `it` / `test` are blanked before matching
 * (reviewer P8a delta M-3), so only code and the SQL strings it sends can count.
 */
const HERE = fileURLToPath(new URL('.', import.meta.url));
const MIGRATIONS = join(HERE, '../../../db/migrations');
const FROM_VERSION = 2026121900034;
const TEST_DIRS = [HERE, join(HERE, '../../../packages/db/test')];

interface Created {
  readonly name: string; // schema.name
  readonly short: string;
  readonly isTrigger: boolean;
  readonly triggers: readonly string[];
  readonly file: string;
}

/** The `-- migrate:up` part of one migration (the down drops what the up created, it is no creation). */
const upPart = (sql: string): string => sql.split(/^-- migrate:down/m)[0] ?? sql;

/** `triggerSource`: the migrations' up parts that may bind a trigger to the function (a later migration may replace a trigger function that an earlier one bound). */
export function createdFunctions(file: string, sql: string, triggerSource: string = upPart(sql)): Created[] {
  const up = upPart(sql);
  const out: Created[] = [];
  const re =
    /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\s*\(([\s\S]*?)\)\s*RETURNS\s+([a-z]+)/gi;
  for (const m of up.matchAll(re)) {
    const [, schema, short, , returns] = m;
    if (schema === undefined || short === undefined) continue;
    const isTrigger = returns?.toLowerCase() === 'trigger';
    const triggers = [
      ...triggerSource.matchAll(
        new RegExp(
          `CREATE\\s+TRIGGER\\s+([a-z_][a-z0-9_]*)[^;]*?EXECUTE\\s+FUNCTION\\s+${schema}\\.${short}\\s*\\(`,
          'gi',
        ),
      ),
    ].map((t) => t[1] ?? '');
    out.push({ name: `${schema}.${short}`, short, isTrigger, triggers, file });
  }
  return out;
}

/** The functions (`schema.name`) that the up part of one migration drops; a comment and the down part drop nothing. */
export function droppedFunctions(sql: string): string[] {
  const up = upPart(sql).replace(/--.*$/gm, '');
  return [...up.matchAll(/DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?([^;]+);/gi)].flatMap((statement) =>
    [...(statement[1] ?? '').matchAll(/([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\s*\(/gi)].map((m) => m[1] ?? ''),
  );
}

/**
 * The functions that still exist after the last migration: nothing can execute one that a LATER migration dropped. It fails closed: a name that was created more than once (another
 * signature, a replacement) stays in the list, because a drop by name does not say which of them is gone.
 */
export function existingAtHead(
  created: readonly Created[],
  drops: readonly { readonly file: string; readonly names: readonly string[] }[],
): Created[] {
  return created.filter(
    (c) =>
      created.filter((other) => other.name === c.name).length > 1 ||
      !drops.some((drop) => drop.file > c.file && drop.names.includes(c.name)),
  );
}

/** The function names of `created` that no integration test source exercises. */
export function unexecuted(created: readonly Created[], testSources: readonly string[]): string[] {
  return created
    .filter((c) => {
      const needles = c.isTrigger
        ? c.triggers.map((t) => new RegExp(`\\b${t}\\b`))
        : [new RegExp(`\\b${c.short}\\s*\\(`)];
      return !testSources.some((src) => needles.some((n) => n.test(src)));
    })
    .map((c) => `${c.name} (${c.file})`);
}

const TEST_CALLEES = new Set(['it', 'test', 'describe']);

/** The identifier at the root of `it`, `it.skipIf(c)`, `it.each(t)`, `describe.only` ... or undefined. */
function rootIdentifier(callee: ts.Expression): string | undefined {
  let node: ts.Expression = callee;
  for (;;) {
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node)) node = node.expression;
    else return undefined;
  }
}

/**
 * The source of a test file with its comments and the titles of its `describe` / `it` / `test` calls blanked (same length, so offsets and lines survive). What is left is code and the
 * strings and templates it sends to the database, which is what "executes a function" means.
 */
export function executableSource(text: string): string {
  const file = ts.createSourceFile('t.ts', text, ts.ScriptTarget.Latest, true);
  const blank: Array<readonly [number, number]> = [];
  const seen = new Set<number>();
  const visit = (node: ts.Node): void => {
    for (const c of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []) {
      if (!seen.has(c.pos)) {
        seen.add(c.pos);
        blank.push([c.pos, c.end]);
      }
    }
    if (ts.isCallExpression(node) && TEST_CALLEES.has(rootIdentifier(node.expression) ?? '')) {
      const title = node.arguments[0];
      if (title !== undefined && (ts.isStringLiteralLike(title) || ts.isTemplateExpression(title)))
        blank.push([title.getStart(), title.getEnd()]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  const chars = [...text];
  for (const [from, to] of blank) for (let i = from; i < to; i += 1) if (chars[i] !== '\n') chars[i] = ' ';
  return chars.join('');
}

const itSources = (): string[] =>
  TEST_DIRS.flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => f.endsWith('.it.ts'))
      .map((f) => executableSource(readFileSync(join(dir, f), 'utf8'))),
  );

const created = (): Created[] => {
  const all = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
  const triggerSource = all.map((f) => upPart(readFileSync(join(MIGRATIONS, f), 'utf8'))).join('\n');
  const scanned = all
    .filter((f) => Number(f.split('_')[0]) >= FROM_VERSION)
    .map((file) => ({ file, sql: readFileSync(join(MIGRATIONS, file), 'utf8') }));
  return existingAtHead(
    scanned.flatMap(({ file, sql }) => createdFunctions(file, sql, triggerSource)),
    scanned.map(({ file, sql }) => ({ file, names: droppedFunctions(sql) })),
  );
};

describe('[ENG-T8] every function of migration 0034 and later is executed by an integration test', () => {
  it('finds the functions of the migrations from 0034 on (the scan is not empty)', () => {
    const names = created().map((c) => c.name);
    expect(names).toContain('commerce.api_lock_applicant');
    expect(names).toContain('commerce.guard_so_ops_insert');
  });
  it('no function of those migrations is left without an integration test that runs it', () => {
    expect(unexecuted(created(), itSources())).toEqual([]);
  });
  it('FAILING CONTROL: a plain function nobody calls and a trigger nobody fires are named; a called function and a fired trigger are not', () => {
    const fns = createdFunctions(
      '0099_x.sql',
      `CREATE FUNCTION a.never_called(p int) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
       CREATE FUNCTION a.called(p int) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
       CREATE FUNCTION a.guard_x() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
       CREATE TRIGGER trg_x BEFORE INSERT ON a.t FOR EACH ROW EXECUTE FUNCTION a.guard_x();
       -- migrate:down
       DROP FUNCTION a.dropped(int);`,
    );
    expect(fns.map((f) => f.name)).toEqual(['a.never_called', 'a.called', 'a.guard_x']);
    expect(unexecuted(fns, ['SELECT a.called(1)'])).toEqual([
      'a.never_called (0099_x.sql)',
      'a.guard_x (0099_x.sql)',
    ]);
    expect(unexecuted(fns, ['SELECT a.called(1); INSERT ... trg_x fires'])).toEqual([
      'a.never_called (0099_x.sql)',
    ]);
  });
  it('[T8-P17.3] FAILING CONTROL: only a drop by a later up part excuses a function; a down part, a comment, an earlier drop and a second signature do not', () => {
    const make = (file: string, name: string) =>
      createdFunctions(file, `CREATE FUNCTION a.${name}(p int) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;`);
    const fns = [
      ...make('0002_x.sql', 'gone'),
      ...make('0002_x.sql', 'down_only'),
      ...make('0002_x.sql', 'comment_only'),
      ...make('0002_x.sql', 'dropped_before'),
      ...make('0002_x.sql', 'twice'),
      ...make('0003_x.sql', 'twice'),
    ];
    const drops = [
      { file: '0001_x.sql', names: droppedFunctions('DROP FUNCTION a.dropped_before(int);') },
      {
        file: '0004_x.sql',
        names: droppedFunctions(
          `DROP FUNCTION a.other(int), a.gone(int);
           DROP FUNCTION a.twice(int);
           -- DROP FUNCTION a.comment_only(int);
-- migrate:down
DROP FUNCTION a.down_only(int);`,
        ),
      },
    ];
    expect(existingAtHead(fns, drops).map((f) => f.name)).toEqual([
      'a.down_only',
      'a.comment_only',
      'a.dropped_before',
      'a.twice',
      'a.twice',
    ]);
  });
  it('FAILING CONTROL (M-3): a trigger named only in a comment or in a test title is NOT executed; named in code it is', () => {
    const fns = createdFunctions(
      '0099_x.sql',
      `CREATE FUNCTION a.guard_x() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
       CREATE TRIGGER trg_x BEFORE INSERT ON a.t FOR EACH ROW EXECUTE FUNCTION a.guard_x();`,
    );
    const mention = [
      '// trg_x fires here',
      '/* trg_x */',
      "it('trg_x refuses a row', () => {});",
      'describe.skipIf(true)(`suite of trg_x`, () => {});',
      "it.each([1])('trg_x %s', () => {});",
    ].join('\n');
    expect(unexecuted(fns, [executableSource(mention)])).toEqual(['a.guard_x (0099_x.sql)']);
    expect(executableSource(mention)).toHaveLength(mention.length);
    expect(
      unexecuted(fns, [executableSource('it(\'t\', () => { sql("INSERT INTO a.t ... trg_x"); });')]),
    ).toEqual([]);
  });
});
