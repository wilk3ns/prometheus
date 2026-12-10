import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { namesReportJson, readerKindOf, readerViolations, stripComments } from './read-boundaries.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../../src');

const files = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
};
const posix = (f: string): string => relative(SRC, f).split(sep).join('/');
const fixture = (name: string): string => readFileSync(join(HERE, 'fixtures', name), 'utf8');

/** [T6 M-C2a][architect M-C1 C1 C2a-9] no module but the vault opens `vault.document.report_json`: the F-E fact views are the door. */
describe('[T6-M-C2a][C2a-9] report_json is read inside modules/vault/ only', () => {
  it('no source file outside modules/vault/ names the column', () => {
    const offenders = files(SRC)
      .filter((f) => !posix(f).startsWith('modules/vault/'))
      .filter((f) => namesReportJson(readFileSync(f, 'utf8')))
      .map(posix);
    expect(offenders).toEqual([]);
  });
  it('FAILING CONTROL: the rule flags a fixture that reads it, and ignores a mention in a comment', () => {
    expect(namesReportJson(fixture('report-json-leak.ts'))).toBe(true);
    expect(namesReportJson("// d.report_json is the vault's business\nconst x = 1;")).toBe(false);
    expect(namesReportJson('/* report_json */ const x = 1;')).toBe(false);
  });
});

/** [T6 M-C2a][reviewer M-5] the raw readers are named FULL: only a `*-full-reader.ts` of the admin module opens `tel.mv_*` or `fb.ai_feedback_event`. */
describe('[T6-M-C2a][M-5] the k>=5 read boundary of the admin module', () => {
  it('every admin-module file respects it (a file that names a raw read is a *-full-reader.ts, a *-k5-reader.ts names only _k5 views)', () => {
    const problems = files(join(SRC, 'modules/admin')).flatMap((f) =>
      readerViolations(basename(f), readFileSync(f, 'utf8')),
    );
    expect(problems).toEqual([]);
  });
  it('FAILING CONTROLS: a k5-named file that reads a raw view, and an ordinary file that reads the feedback table, are flagged; the good fixtures are not', () => {
    expect(readerViolations('leaky-k5-reader.ts', fixture('admin/leaky-k5-reader.ts')).join('\n')).toMatch(
      /not a \*-full-reader\.ts/,
    );
    expect(readerViolations('leaky-k5-reader.ts', fixture('admin/leaky-k5-reader.ts')).join('\n')).toMatch(
      /fb\.v_feedback_daily, which is not a _k5 view/,
    );
    expect(readerViolations('leaky-handler.ts', fixture('admin/leaky-handler.ts')).join('\n')).toMatch(
      /fb\.ai_feedback_event/,
    );
    expect(readerViolations('good-full-reader.ts', fixture('admin/good-full-reader.ts'))).toEqual([]);
    expect(readerViolations('good-k5-reader.ts', fixture('admin/good-k5-reader.ts'))).toEqual([]);
  });
  it('the kind of a file is its name; a comment never counts', () => {
    expect(readerKindOf('observatory-full-reader.ts')).toBe('FULL');
    expect(readerKindOf('observatory-k5-reader.ts')).toBe('K5');
    expect(readerKindOf('observatory.ts')).toBe('NONE');
    expect(stripComments("const a = '// not a comment'; // tel.mv_x")).toBe("const a = '// not a comment'; ");
  });
});
