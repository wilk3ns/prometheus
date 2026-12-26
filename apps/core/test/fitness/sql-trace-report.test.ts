import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { reportProblems, scratchDatabaseProblem } from '../../../../scripts/sql-trace-report.mjs';

/**
 * [R1 early read M-17][ADR-S-T8-14] `trace:check` reads the vitest JSON report instead of trusting its exit status: a skipped integration test, a missing file or an empty run is not green. Each rule has its
 * failing control; the scratch database option can never name the shared integration database.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const FILES = ['apps/core/test/a.it.ts', 'apps/core/test/b.it.ts'];
const report = (tests: Record<string, string[]>) => ({
  testResults: Object.entries(tests).map(([name, statuses]) => ({
    name: `C:\\repo\\${name.replace(/\//g, '\\')}`,
    assertionResults: statuses.map((status, i) => ({ status, fullName: `${name} #${String(i)}` })),
  })),
});

describe('[M-17] the guard report', () => {
  it('CONTROL: every file ran and every test passed is acceptable', () => {
    expect(
      reportProblems(report({ [FILES[0] ?? '']: ['passed', 'passed'], [FILES[1] ?? '']: ['passed'] }), FILES),
    ).toEqual([]);
  });

  it('a skipped, todo or failed test is a problem even though vitest may exit 0', () => {
    for (const status of ['skipped', 'pending', 'todo', 'failed'])
      expect(
        reportProblems(report({ [FILES[0] ?? '']: ['passed', status], [FILES[1] ?? '']: ['passed'] }), FILES),
        status,
      ).toHaveLength(1);
  });

  it('a file that did not run is a problem (a guard file that is not found, or filtered out)', () => {
    expect(reportProblems(report({ [FILES[0] ?? '']: ['passed'] }), FILES)).toEqual([
      expect.stringContaining('b.it.ts: the report has no result for it'),
    ]);
  });

  it('an empty report proves nothing', () => {
    expect(reportProblems({ testResults: [] }, [])).toEqual(['no test passed (an empty run proves nothing)']);
    expect(reportProblems(undefined, FILES).length).toBeGreaterThan(0);
  });
});

describe('[trace:check --database] the scratch database option', () => {
  it('accepts prometheus_<name>_it and refuses the shared integration database, the main one and anything else', () => {
    expect(scratchDatabaseProblem('prometheus_trace_it')).toBeUndefined();
    expect(scratchDatabaseProblem('prometheus_p5d_trace_it')).toBeUndefined();
    for (const bad of [
      'prometheus_it',
      'prometheus',
      'prometheus_trace',
      'other_trace_it',
      'prometheus__it',
      'Prometheus_x_it',
      'prometheus_x-y_it',
      '',
    ])
      expect(scratchDatabaseProblem(bad), bad).toBeDefined();
  });

  it('the CLI wires it: the option sets PG_DATABASE for the guard run, the default run does not', () => {
    const text = readFileSync(join(REPO, 'scripts/sql-trace.mjs'), 'utf8');
    expect(text).toContain('env.PG_DATABASE = name');
    expect(text).toContain('scratchDatabaseProblem(name)');
    // without the option no database variable is passed: the guard resets prometheus_it exactly as before
    expect(text).toMatch(/const env = \{\};/);
  });
});
