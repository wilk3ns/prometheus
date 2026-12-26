import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pgErrorCode } from '@prometheus/db';
import type { SuperuserSession } from '@prometheus/db/testing';

/** The server's answer to `statement` as `login` (the column `v` it returns, else 'ACCEPTED'), over `rows` that no trigger and no foreign key saw; `setup` is DDL of a control. Rolled back. */
export async function as(
  s: SuperuserSession,
  login: string,
  statement: string,
  over: { rows?: string; setup?: string } = {},
): Promise<string> {
  await s.query('BEGIN');
  try {
    await s.query(
      `SET LOCAL session_replication_role = replica; ${over.rows ?? 'SELECT 1'}; SET LOCAL session_replication_role = origin; ${over.setup ?? 'SELECT 1'}; SET LOCAL SESSION AUTHORIZATION ${login}`,
    );
    return (await s.query<{ v?: string }>(statement))[0]?.v ?? 'ACCEPTED';
  } catch (error) {
    return `${pgErrorCode(error) ?? 'NO_SQLSTATE'} ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    await s.query('ROLLBACK');
  }
}

const MIGRATIONS = fileURLToPath(new URL('../../../../db/migrations/', import.meta.url));

/** The definition of `fn` that the down of migration `version` puts back: the function as it was before that migration, for a failing control. */
export function functionBefore(version: string, fn: string): string {
  const file = readdirSync(MIGRATIONS).find((f) => f.startsWith(version));
  if (file === undefined) throw new Error(`no migration ${version}`);
  const down = readFileSync(`${MIGRATIONS}${file}`, 'utf8').split('-- migrate:down')[1] ?? '';
  const start = down.indexOf(`CREATE OR REPLACE FUNCTION ${fn}(`);
  const end = down.indexOf('END $$;', start);
  if (start < 0 || end < 0) throw new Error(`the down of ${version} does not restore ${fn}`);
  return down.slice(start, end + 'END $$'.length);
}
