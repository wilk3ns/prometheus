import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { refundLooseningHits } from './literal-scan.js';

const CORE = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REPO = resolve(CORE, '../..');

const files = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === 'dist') continue;
    if (statSync(p).isDirectory()) files(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
};

/** The local imports of a source file (`from './x.js'`), resolved to `.ts` paths. */
const importsOf = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)\.js'/g)].map((m) =>
    resolve(dirname(file), `${m[1] ?? ''}.ts`),
  );

/** Everything reachable from `entry` through relative imports. */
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

/** Files that may loosen a trigger on a refund table, with the one-line reason and how many statements they may hold. */
const LOOSENING_ALLOWLIST: Readonly<Record<string, { readonly reason: string; readonly max: number }>> = {
  'rollback-preflight.it.ts': {
    reason:
      'seeds a bare request row in a scratch database (no FK parents) to probe the 0018 rollback preflight count',
    max: 1,
  },
  'settlement-alerts.it.ts': {
    reason:
      'back-dates a CLAIM audit row and its obligation inside one SET LOCAL transaction (the audit guard demands same-instant rows)',
    max: 1,
  },
};

describe('[T6-M-A3][B-3] the trigger is never loosened by a test', () => {
  it('no statement under test/, tests/ or packages/ disables a trigger or the replication role on a refund table (allowlist: two audited files)', () => {
    const roots = [join(CORE, 'test'), join(REPO, 'tests'), join(REPO, 'packages')];
    const offenders = roots
      .flatMap((r) => files(r))
      .filter((f) => !/t6-refund-gate\.test\.ts$|literal-scan\.ts$/.test(f))
      .map((f) => ({ f, hits: refundLooseningHits(readFileSync(f, 'utf8')).length }))
      .filter(({ f, hits }) => hits > (LOOSENING_ALLOWLIST[basename(f)]?.max ?? 0))
      .map(({ f }) => relative(REPO, f));
    expect(offenders).toEqual([]);
  });
  it('the allowlist is exact: every entry still holds the statement it excuses (a stale entry must be removed)', () => {
    for (const [name, entry] of Object.entries(LOOSENING_ALLOWLIST)) {
      const file = files(join(CORE, 'test')).find((f) => f.endsWith(name));
      expect(file, name).toBeDefined();
      expect(refundLooseningHits(readFileSync(file ?? '', 'utf8')).length, `${name}: ${entry.reason}`).toBe(
        entry.max,
      );
    }
  });
  it('control: the matcher flags a multi-line literal and an adminCleanupTx call, and ignores a comment and a non-refund table', () => {
    const multiLine = [
      'const s = `SET session_replication_role = replica;',
      '  DELETE FROM commerce.settlement_obligation`;',
    ].join(String.fromCharCode(10));
    const cleanup = "adminCleanupTx(['UPDATE commerce.refund_approval_request SET status = 1']);";
    expect(refundLooseningHits(multiLine)).toHaveLength(1);
    expect(refundLooseningHits(cleanup)).toHaveLength(1);
    expect(
      refundLooseningHits('// SET session_replication_role = replica on commerce.settlement_obligation'),
    ).toEqual([]);
    expect(
      refundLooseningHits("adminSql('SET session_replication_role = replica; DELETE FROM msg.outbox')"),
    ).toEqual([]);
  });
});

describe('[T6-M-A3][TC-21 residual 3][M-4] the interim approval CLI is not on the prod path', () => {
  const server = join(CORE, 'src/server.ts');
  const prod = join(CORE, 'src/composition/prod.ts');
  it('neither the server, the bootstrap nor the prod composition can reach anything under `cli/` (the approval CLI and its composition live there)', () => {
    for (const entry of [server, prod, join(CORE, 'src/bootstrap.ts')]) {
      const hit = [...reachable(entry)].filter((f) => /[\\/]cli[\\/]/.test(f));
      expect(hit, entry).toEqual([]);
    }
  });
  it('the SQL function behind `approve` is named only by its migration, its one adapter and tests', () => {
    const users = files(join(CORE, 'src')).filter((f) =>
      readFileSync(f, 'utf8').includes('approve_refund_request_cli'),
    );
    expect(users.map((f) => relative(join(CORE, 'src'), f).replaceAll('\\', '/'))).toEqual([
      'modules/commerce/infra/refund-approver.ts',
    ]);
  });
  it('the ops_admin role is granted to a dev login only by the local-profile script; no migration grants it to anyone', () => {
    const migrations = readdirSync(join(REPO, 'db/migrations'))
      .filter((f) => f.endsWith('.sql'))
      .map((f) => [f, readFileSync(join(REPO, 'db/migrations', f), 'utf8')] as const);
    const grants = migrations.flatMap(([f, text]) =>
      text
        .split('\n')
        .filter((l) => /GRANT\s+ops_admin\s+TO/i.test(l) && !/CURRENT_USER/i.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
    expect(grants).toEqual([]);
    const db = readFileSync(join(REPO, 'scripts/db.mjs'), 'utf8');
    const devRoles = db.slice(db.indexOf('function devRoles'));
    expect(devRoles).toMatch(/INFRA_PROFILE[^]*?!== 'local'/);
    expect(devRoles).toContain('GRANT ops_admin TO ops_local');
    expect(devRoles).toContain('GRANT ops_admin TO ops_api_login');
  });
});
