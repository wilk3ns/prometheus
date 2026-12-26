// Vitest globalSetup for the `it` project: fresh, fully migrated `<PG_DATABASE>_it` database per run.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { REPO_ROOT, adminUrl, applyLocalDefaults } from './env.mjs';

const { Client } = createRequire(`${REPO_ROOT}package.json`)('pg');

/**
 * Leftover-mutant tripwire (consult-5 c): the L10 control rewrites `compliance.chain_before_insert()` inside the test
 * database. After a fresh `db:reset` the function must carry BOTH lock tokens; if it does not, a mutant survived (or
 * the reset did not restore the migration text) and every chain assertion of the run would be meaningless.
 */
async function assertChainLocksIntact(database) {
  const client = new Client({ connectionString: adminUrl(database) });
  await client.connect();
  try {
    const { rows } = await client.query(
      "SELECT pg_get_functiondef('compliance.chain_before_insert()'::regprocedure) AS def",
    );
    const def = rows[0]?.def ?? '';
    for (const token of ['pg_advisory_xact_lock', 'FOR UPDATE']) {
      if (!def.includes(token))
        throw new Error(
          `L10 tripwire: compliance.chain_before_insert() lacks '${token}' after db:reset (leftover mutant)`,
        );
    }
  } finally {
    await client.end();
  }
}

export default async function setup() {
  applyLocalDefaults();
  const itDb = process.env.PG_DATABASE.endsWith('_it')
    ? process.env.PG_DATABASE
    : `${process.env.PG_DATABASE}_it`;
  process.env.PG_DATABASE = itDb;
  const res = spawnSync(process.execPath, [`${REPO_ROOT}scripts/db.mjs`, 'reset'], {
    stdio: 'inherit',
    env: process.env,
  });
  if (res.status !== 0)
    throw new Error('integration DB reset failed - is the compose stack up (`pnpm stack:up`)?');
  await assertChainLocksIntact(itDb);
  // R1 cycle 2: the clean state the per-file guard measures departures from must itself hold at the start of the run
  const { assertCleanStart, readDepartures } = await import('../apps/core/test/support/global-state.ts');
  assertCleanStart(readDepartures());
}
