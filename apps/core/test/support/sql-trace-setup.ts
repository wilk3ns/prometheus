import { afterEach, beforeEach } from 'vitest';
import {
  appendTrace,
  quiesceSqlTrace,
  startSqlTrace,
  stopSqlTrace,
} from '../../../../packages/db/test/sql-trace.js';

/**
 * Vitest setup file of the `it` project: inert unless `SQL_TRACE_OUT` names a file, in which case every test appends the SQL its
 * database traffic produced (`scripts/sql-trace.mjs capture`).
 */
const out = process.env['SQL_TRACE_OUT'];
if (out !== undefined && out !== '') {
  beforeEach(() => startSqlTrace());
  afterEach(async (ctx) => {
    await quiesceSqlTrace();
    appendTrace(out, `${ctx.task.file.name}::${ctx.task.name}`, stopSqlTrace());
  });
}
