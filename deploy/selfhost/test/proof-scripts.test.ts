// T8 P17.0: what the proof scripts may do to a deployment, read from their source (running them needs a whole stack).
import { readdirSync, readFileSync } from 'node:fs';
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

describe('[T8 P17.0] objects are stored with `mc cp` from a file: `mc pipe` reserves hundreds of MB for input of unknown size and is sometimes killed by the memory limit', () => {
  const pipes = (text: string): string[] =>
    text.split('\n').filter((line) => /\bmc(q| --quiet)? pipe\b/.test(line) && !/^\s*(\/\/|#)/.test(line));

  it('no script of deploy/selfhost runs it', () => {
    const root = new URL('../', import.meta.url);
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((f) => f.replaceAll('\\', '/'))
      .filter((f) => /\.(ts|mjs|sh|yaml)$/.test(f) && !/(^|\/)(node_modules|generated)\//.test(f))
      // this file plants the control below
      .filter((f) => f !== 'test/proof-scripts.test.ts');
    expect(files).toContain('proof/whole-stack.mjs');
    expect(files.filter((f) => pipes(readFileSync(new URL(f, root), 'utf8')).length > 0)).toEqual([]);
  });

  it('CONTROL: the two lines the proofs used to run are found', () => {
    expect(pipes('  head -c 9 /dev/urandom | mc pipe root/$b/x >/dev/null')).toHaveLength(1);
    expect(pipes("printf '%s' '${content}' | mc pipe r/clean-vault/doc/c`")).toHaveLength(1);
  });
});
