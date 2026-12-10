import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');

const files = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
};

const importsOf = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)\.js'/g)].map((m) =>
    resolve(dirname(file), `${m[1] ?? ''}.ts`),
  );

const reachable = (entry: string): Set<string> => {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const f = stack.pop() ?? '';
    if (seen.has(f)) continue;
    seen.add(f);
    stack.push(...importsOf(f));
  }
  return seen;
};
const posix = (f: string): string => relative(SRC, f).split(sep).join('/');
const rel = (set: Set<string>): string[] => [...set].map(posix);

/**
 * [T6-M-C1][TC-19 F-04][guardrails: admin plane separate from the public API (ADR-020 privilege wall)] the public core never mounts `/api/v1/admin/*`
 * and a compromise of it holds no path to admin sessions or challenges: the two processes share no admin code.
 */
describe('[T6-M-C1] the ops-api is a separate process', () => {
  it('nothing the public core (server.ts, dev.ts, prod.ts, app.ts) can reach is admin code', () => {
    for (const entry of ['server.ts', 'composition/prod.ts', 'composition/dev.ts', 'http/app.ts']) {
      const reach = rel(reachable(join(SRC, entry)));
      const admin = reach.filter(
        (f) =>
          f.startsWith('modules/admin/') ||
          f === 'composition/ops-api.ts' ||
          f === 'http/ops-app.ts' ||
          f === 'ops-server.ts' ||
          f.startsWith('cli/ops-admin'),
      );
      expect(admin, entry).toEqual([]);
    }
  });

  it('the ops-api entry reaches no public route registration, and no dev / prod composition of the public core', () => {
    const reach = rel(reachable(join(SRC, 'ops-server.ts')));
    for (const forbidden of [
      'http/app.ts',
      'http/route-table.ts',
      'composition/dev.ts',
      'composition/prod.ts',
      'composition/adapters.ts',
      'bootstrap.ts',
    ])
      expect(reach, forbidden).not.toContain(forbidden);
  });

  it('the literal /api/v1/admin appears in the admin module (the table) and its wiring only', () => {
    const offenders = files(SRC)
      .filter((f) => readFileSync(f, 'utf8').includes('/api/v1/admin'))
      .map(posix)
      .filter((f) => !f.startsWith('modules/admin/'));
    expect(offenders).toEqual([]);
  });
});
