// T8 P17.0: what the proof scripts may do to a deployment, read from their source (running them needs a whole stack).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertRehearsal } from '../proof/rehearsal-only.js';

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const BREAK_GLASS = read('../proof/break-glass.ts');

describe('[T8 P17.0][R2C2-MEDIUM-3] the break-glass proof never touches a live deployment', () => {
  it('a deployment that is not a rehearsal is refused', () => {
    expect(() => assertRehearsal({ project: 'prometheus-selfhost', mode: 'live' })).toThrow(
      /prometheus-selfhost is a live deployment\. Nothing was changed/,
    );
  });

  it('CONTROL: a rehearsal goes on', () => {
    expect(() => assertRehearsal({ project: 'prometheus-selfhost', mode: 'rehearsal' })).not.toThrow();
  });

  it('the refusal is the first thing after the record of the deployment is read, before every write', () => {
    // `main(` enrols the administrator, `stack.psql(` and `stack.compose(` write the scratch rows and the file
    const body = BREAK_GLASS.slice(BREAK_GLASS.lastIndexOf('\nimport '));
    const guard = body.indexOf('assertRehearsal(stack.state)');
    expect(guard).toBeGreaterThan(body.indexOf('await openStack('));
    for (const write of ['main([', 'stack.psql(', 'stack.compose(', 'writeFileSync(', 'runHelper(']) {
      const first = body.indexOf(write);
      expect(first, write).toBeGreaterThan(-1);
      expect(guard, `the guard stands before ${write}`).toBeLessThan(first);
    }
  });

  it('every command its header names is a script of the repository', () => {
    const { scripts } = JSON.parse(read('../../../package.json')) as { scripts: Record<string, string> };
    const header = BREAK_GLASS.slice(0, BREAK_GLASS.indexOf('\nimport '));
    const named = [...header.matchAll(/pnpm ([a-z:-]+)/g)].map((m) => m[1] ?? '');
    expect(named).toContain('selfhost:down');
    for (const name of named) expect(scripts, name).toHaveProperty([name]);
  });
});
