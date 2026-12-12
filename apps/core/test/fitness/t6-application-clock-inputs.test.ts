import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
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

/**
 * The inputs of a vault retention clock that live on `apps.application`. The recompute sweep finds an application by its `updated_at` against the
 * persisted watermark (carry C-1), so a transition that moves one of these columns WITHOUT bumping `updated_at` is invisible to the sweep: the clock
 * would stay wrong until a human noticed. (`closed_at` is stamped by a trigger in the same UPDATE as the `status` it follows.)
 */
const CLOCK_INPUTS = ['status', 'decision_outcome', 'decided_at', 'closed_at', 'official_deadline_at'];

/** Every statement that updates `apps.application`: a Kysely `updateTable(...)` chain up to its `.execute` / `.returning`, or a raw `UPDATE ... SET ... WHERE`. */
export function applicationUpdates(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(
    /updateTable\('apps\.application(?: as \w+)?'\)([\s\S]*?)\.(?:execute|executeTakeFirst|executeTakeFirstOrThrow)\(/g,
  ))
    out.push(m[1] ?? '');
  for (const m of source.matchAll(/UPDATE apps\.application\b([\s\S]*?)(?:WHERE|RETURNING|`)/g))
    out.push(m[1] ?? '');
  return out;
}

const setsClockInput = (statement: string): boolean =>
  CLOCK_INPUTS.some((c) => new RegExp(String.raw`(^|[\s{,(])${c}\s*(:|=)`).test(statement));
const bumpsUpdatedAt = (statement: string): boolean => /\bupdated_at\b/.test(statement);

/** [T6-M-C2a][carry C-1][reviewer M-A4 L-B][guardrails: F-17 retention clocks] every clock-input transition of an application bumps `updated_at`. */
describe('[T6-M-C2a][C-1] every writer of a retention-clock input bumps apps.application.updated_at', () => {
  const sources = files(SRC).map((f) => ({ file: relative(SRC, f), text: readFileSync(f, 'utf8') }));
  const statements = sources.flatMap((s) =>
    applicationUpdates(s.text).map((statement) => ({ file: s.file, statement })),
  );

  it('finds the writers (a scan that finds none proves nothing)', () => {
    expect(statements.length).toBeGreaterThanOrEqual(10);
    expect(statements.filter((s) => setsClockInput(s.statement)).length).toBeGreaterThanOrEqual(3);
  });

  it('no statement that sets status, decision_outcome, decided_at, closed_at or official_deadline_at leaves updated_at alone', () => {
    const offenders = statements
      .filter((s) => setsClockInput(s.statement) && !bumpsUpdatedAt(s.statement))
      .map((s) => `${s.file}: ${s.statement.replace(/\s+/g, ' ').slice(0, 140)}`);
    expect(offenders).toEqual([]);
  });

  it('CONTROL: the scanner flags a transition that forgets updated_at and passes one that sets it', () => {
    const bad = applicationUpdates(
      "trx.updateTable('apps.application').set({ status: 'CANCELLED_INELIGIBLE' }).where('id', '=', id).execute()",
    );
    const good = applicationUpdates(
      "trx.updateTable('apps.application').set({ status: 'CANCELLED_INELIGIBLE', updated_at: sql`now()` }).where('id', '=', id).execute()",
    );
    expect(bad.some((s) => setsClockInput(s) && !bumpsUpdatedAt(s))).toBe(true);
    expect(good.some((s) => setsClockInput(s) && !bumpsUpdatedAt(s))).toBe(false);
    const raw = applicationUpdates('UPDATE apps.application SET closed_at = now() WHERE id = ${id}');
    expect(raw.some((s) => setsClockInput(s) && !bumpsUpdatedAt(s))).toBe(true);
  });
});
