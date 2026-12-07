/**
 * `pnpm smoke:t6` — ENG-T6 M-0 stage against `docker compose up --wait` (no application process: M-0 ships no new route). It proves, on the
 * LIVE database and the built registry, the three M-0 invariants that no unit test can see:
 *   1. the registry snapshot (version, exact row count, kinds) is the frozen one, deep-frozen at runtime, and covers both golden programs;
 *   2. every wiki university / city slug in the database is mintable as a durable `WikiNodeRef` (a non-conforming one fails WF-02 closed);
 *   3. `dbos_core` holds nothing a canary scan can find (snapshot / identity / expiry keys, the canary applicant's values) after the
 *      journeys `smoke:t5` ran against it (run `smoke:t5` first: this stage reads what U-2 left behind).
 * It is deliberately small and read-only: the canary applicant journey through the real workflows is `dbos-canary` in the IT suite.
 */
import { readFileSync } from 'node:fs';
import { makeCanaryApplicant, scanDbosCore } from '../../packages/db/test/dbos-canary.js';
import { extractDocuments } from '../../apps/core/src/modules/apps/domain/blueprint.js';
import {
  REQUIREMENT_REGISTRY,
  REQUIREMENT_REGISTRY_VERSION,
  registryHandlingOf,
} from '../../apps/core/src/modules/vault/domain/requirement-registry.js';
import { GOLDEN_FILES, goldenPath } from './test/support/golden.js';
import { adminQuery, check, run, step } from './support/smoke-kit.js';

const log = (line: string): void => console.log(`[smoke:t6] ${line}`);

async function main(): Promise<void> {
  await step('0 stack up (compose --wait) and migrations', () => {
    run('docker', ['compose', '-f', 'deploy/compose/compose.yaml', 'up', '-d', '--wait']);
    run(process.execPath, ['scripts/db.mjs', 'migrate']);
  });

  await step(
    '1 registry snapshot: version, 33 rows, deep-frozen, both goldens fully classified, an unknown code is UNCLASSIFIED',
    () => {
      check(REQUIREMENT_REGISTRY_VERSION === 1, 'registry version 1', REQUIREMENT_REGISTRY_VERSION);
      check(
        Object.keys(REQUIREMENT_REGISTRY).length === 33,
        'registry has 33 rows',
        Object.keys(REQUIREMENT_REGISTRY).length,
      );
      check(Object.isFrozen(REQUIREMENT_REGISTRY), 'registry map is frozen');
      check(
        Object.values(REQUIREMENT_REGISTRY).every((r) => Object.isFrozen(r)),
        'every registry row is frozen',
      );
      const kinds = new Map<string, number>();
      for (const row of Object.values(REQUIREMENT_REGISTRY))
        kinds.set(row.kind, (kinds.get(row.kind) ?? 0) + 1);
      log(`  kinds: ${JSON.stringify(Object.fromEntries(kinds))}`);
      check((kinds.get('PASSPORT') ?? 0) === 2, 'two passport codes');
      for (const file of Object.values(GOLDEN_FILES).filter(
        (f): f is string => typeof f === 'string' && f.endsWith('.json'),
      )) {
        const json = JSON.parse(readFileSync(goldenPath(file), 'utf8')) as Record<string, unknown>;
        const spec = json['layer_4_program_season_spec'];
        if (typeof spec !== 'object' || spec === null) continue;
        for (const d of extractDocuments(spec as Record<string, unknown>))
          check(
            registryHandlingOf(d.requirement_code).kind !== 'UNCLASSIFIED',
            `${file}: ${d.requirement_code} is classified`,
          );
      }
      check(
        registryHandlingOf('ZZ_SMOKE_UNKNOWN').kind === 'UNCLASSIFIED',
        'an unknown code is UNCLASSIFIED',
      );
    },
  );

  await step('2 slug query: every wiki university / city id is a mintable WikiNodeRef', () => {
    const bad = adminQuery(
      `SELECT count(*) FROM (SELECT id FROM wiki.university WHERE id !~ '^[a-z0-9-]{1,64}$' UNION ALL SELECT id FROM wiki.city_profile WHERE id !~ '^[A-Z]{2}-[A-Z0-9-]{1,61}$') s`,
    );
    check(bad === '0', 'no non-conforming slug', bad);
  });

  await step('3 canary scan of dbos_core: the key scan and a fresh canary applicant find nothing', () => {
    const hits = scanDbosCore(adminQuery, [makeCanaryApplicant()]);
    check(hits.length === 0, 'dbos_core canary scan = 0 hits', hits.slice(0, 5));
  });

  log('SMOKE T6 PASSED');
}

main().catch((error: unknown) => {
  log(`unhandled: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  log('SMOKE T6 FAILED');
  process.exitCode = 1;
});
