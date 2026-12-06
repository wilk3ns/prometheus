import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

/** `.ops(` on the commerce runner: the ops CLI lane has no semaphore and no permit, so no service may use it. */
const OPS_CALL = /\b(?:runner|commerce\.runner|this\.runner|d\.runner|deps\.runner)\s*\.\s*ops\s*[(<]/;

/**
 * [T5-G4][TECH_CONSULT-11 Q2] `CommerceRunner.ops` is the ops CLI's lane ONLY: an unbounded L0 transaction inside the
 * server process would defeat the HTTP / driver / workflow gates. Anything under `src/` outside the runner itself and
 * `src/cli/**` that calls it fails this test; the control proves the matcher sees such a call.
 */
describe('[T5-G4][Q2] runner.ops is CLI-only', () => {
  it('no source file outside the runner and src/cli calls runner.ops', () => {
    const offenders = sources(SRC)
      .map((f) => relative(SRC, f).split(sep).join('/'))
      .filter((rel) => rel !== 'modules/commerce/infra/commerce-runner.ts' && !rel.startsWith('cli/'))
      .filter((rel) => OPS_CALL.test(readFileSync(join(SRC, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('control: the matcher flags the pre-fix call the Scenario A entry store used to make', () => {
    expect(OPS_CALL.test('return await this.runner.ops((trx) => this.enterIn(trx, input));')).toBe(true);
    expect(OPS_CALL.test('return await this.runner.workflow((trx) => this.enterIn(trx, input));')).toBe(
      false,
    );
  });
});

/**
 * [T5-G4][TECH_CONSULT-10 M-3] the recording `BlueprintResolutionPort` of M-A was a placeholder for the WF-02 starter: no
 * class of that name, and nothing that implements the port without starting a workflow, may exist under `src/`
 * (the harness double lives in `test/support`).
 */
describe('[T5-G4][M-3] the recording WF-02 double never reaches src', () => {
  it('no Recording*Blueprint* class in src; the port is implemented only by the DBOS starter', () => {
    const files = sources(SRC);
    const recording = files.filter((f) => /class\s+Recording\w*Blueprint/.test(readFileSync(f, 'utf8')));
    expect(recording.map((f) => relative(SRC, f))).toEqual([]);
    const implementers = files
      .filter((f) =>
        /implements\s+BlueprintResolutionPort|registerBlueprintWorkflow\(/.test(readFileSync(f, 'utf8')),
      )
      .map((f) => relative(SRC, f).split(sep).join('/'))
      .sort();
    expect(implementers).toEqual(['composition/apps.ts', 'modules/apps/infra/dbos-blueprint.ts']);
  });

  it('control: the matcher flags the M-A recording class', () => {
    expect(
      /class\s+Recording\w*Blueprint/.test('export class RecordingBlueprintResolution implements X {}'),
    ).toBe(true);
  });
});
