#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { deploymentMarkerCheck, runEntry } from '@prometheus/boot';
import { loadProdCuratorConfig } from '@prometheus/config';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { openSecrets } from '@prometheus/secrets-file';
import { proveEgressIsolation } from './composition/egress.js';
import { curatorSecretNames, openProdRuntime } from './composition/prod.js';
import { countSeedRows } from './persistence/kysely-wiki-repository.js';
import { parseAzLaunch } from './seed/az-launch.js';
import { applySeed, seedPolicyFor } from './seed/seed.js';

/**
 * `pnpm seed:az-launch` against a deployed stack: a one-shot in the curator's container (the curator is the only writer of the Wiki). It seeds the reviewed launch catalogue that is part of the image and
 * prints what the database held before and after; running it again adds nothing.
 */
const FIXTURE = '/app/fixtures/az-launch-targets.json';

async function main(): Promise<void> {
  const config = loadProdCuratorConfig(process.env);
  // the file is judged before the database is touched
  const seed = parseAzLaunch(await readFile(FIXTURE), seedPolicyFor(config));
  // the same process rights as the curator, so the same proof before anything is opened
  const stop = new AbortController();
  const egress = await proveEgressIsolation(config.profile, {
    signal: stop.signal,
    onBreach: () => process.exit(1),
  });
  const secrets = openSecrets(config.secrets, curatorSecretNames(config));
  const { runtime } = await openProdRuntime(
    config,
    secrets,
    deploymentMarkerCheck(config.deployment.vendorMode),
    egress,
  );
  try {
    const before = await countSeedRows(runtime.db);
    await applySeed(runtime.repo, seed, createUuidV7Generator(systemClock));
    const after = await countSeedRows(runtime.db);
    console.log(JSON.stringify({ command: 'seed-az-launch', before, after }));
  } finally {
    stop.abort();
    await runtime.close();
  }
}

runEntry('wiki-curator', main);
