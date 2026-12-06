// Provisions the DBOS Transact system schema (`dbos`) with the privileged migrator role, then grants the
// curator's runtime role access to it. Runtime processes launch DBOS with `runMigrations: false`, so no
// application role ever needs DDL rights (ENG-01 §1 durable workflows; ENG-T2 §4).
//   node scripts/dbos-migrate.mjs <database>
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, adminUrl, applyLocalDefaults } from './env.mjs';

applyLocalDefaults();
const database = process.argv[2];
if (!database) {
  console.error('usage: node scripts/dbos-migrate.mjs <database>');
  process.exit(2);
}
// The SDK is a dependency of the only workflow host (apps/wiki-curator); resolve it from there.
const requireFromCurator = createRequire(`${REPO_ROOT}apps/wiki-curator/package.json`);
const { DBOS } = await import(pathToFileURL(requireFromCurator.resolve('@dbos-inc/dbos-sdk')).href);
// ENG-T3 Q5: the curator keeps `dbos` (wiki_writer); apps/core gets its own `dbos_core` (dbos_sys, ENG-T4 consult item 4).
for (const [schemaName, applicationRole] of [
  ['dbos', 'wiki_writer'],
  ['dbos_core', 'dbos_sys'],
]) {
  await DBOS.migrate(adminUrl(database), { schemaName, applicationRole });
  console.log(`dbos:migrate OK -> ${database} (schema ${schemaName}, role ${applicationRole})`);
}
