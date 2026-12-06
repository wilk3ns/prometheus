import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * F-1 (ENG-T4 §4.1, human ruling 2026-12-01: reproduce first, then fix). A terminated backend emits `error` on the
 * pool's idle client or the checked-out client; without listeners Node exits the process. The child runs the real
 * scenario; the CONTROL replays the pre-fix pool (no listeners) and must crash, so the test provably reaches the
 * hazard.
 */
const here = dirname(fileURLToPath(import.meta.url));
const child = join(here, 'support', 'lost-connection-child.ts');
const repoRoot = join(here, '..', '..', '..');

function runChild(mode: 'idle' | 'active', env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ['--conditions=@prometheus/source', '--import', 'tsx', child, mode], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const line = r.stdout.trim().split('\n').pop() ?? '';
  return { status: r.status, stdout: line, stderr: r.stderr };
}

/**
 * A copy of the pre-fix factory (`new pg.Pool`, no `error` listeners: the exact fd46bdd behaviour), generated beside
 * the child so module resolution finds `pg` and `kysely`; git-ignored and removed after the run.
 */
function withBareFactory<T>(run: (moduleUrl: string) => T): T {
  const file = join(here, 'support', 'bare-factory.generated.ts');
  const source = readFileSync(join(here, '..', 'src', 'factory.ts'), 'utf8');
  const bare = source.replace('instrumentPool(pool, options.sink);', '');
  if (bare === source) throw new Error('factory.ts no longer calls instrumentPool(pool, options.sink)');
  writeFileSync(file, bare.replace("'./generated/db.js'", "'../../src/generated/db.js'"));
  try {
    return run(pathToFileURL(file).href);
  } finally {
    rmSync(file, { force: true });
  }
}

describe('F-1 lost database connection must never crash the process', () => {
  it('CONTROL: a pool with no error listeners dies when its idle backend is terminated', () => {
    const r = withBareFactory((url) => runChild('idle', { FACTORY_MODULE: url }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/terminating connection|57P01|Unhandled 'error'/i);
  });

  it('idle client: the instrumented pool survives and serves a fresh connection', () => {
    const r = runChild('idle');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ mode: 'idle', alive: true });
  });

  it('mid-transaction: the unit of work fails as DbSessionLostError and the process survives', () => {
    const r = runChild('active');
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout) as { outcome: string; alive: boolean };
    expect(out.alive).toBe(true);
    expect(out.outcome).toMatch(/tx=DbSessionLostError/);
  });
});
