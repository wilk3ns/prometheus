#!/usr/bin/env node
import { text } from 'node:stream/consumers';
import { loadProdCoreConfig } from '@prometheus/config';
import { openSecrets } from '@prometheus/infra-adapters/file-secrets';
import { runEntry } from '@prometheus/boot';
import { coreSecretNames } from './composition/prod-secrets.js';
import { RestoreReplayRequest, runRestoreReplay } from './composition/restore-replay.js';

/**
 * One run and exit: `selfhost:restore` runs this in a one-shot container of the `core` image (`compose run --rm --no-deps core node dist-prod/prod-restore-replay.js`), the request on standard input,
 * one JSON line per thing done. Exit 0: applied and verified. Exit 3: the compliance records do not verify. Anything else: not applied.
 */
const CHAINS_BROKEN = 3;

async function main(): Promise<void> {
  const config = loadProdCoreConfig(process.env);
  const request = RestoreReplayRequest.parse(JSON.parse(await text(process.stdin)));
  const secrets = openSecrets(config.secrets, coreSecretNames(config));
  const emit = (line: Record<string, unknown>): void => console.log(JSON.stringify(line));
  const verified = await runRestoreReplay(config, secrets, request, emit);
  if (verified) emit({ done: true });
  else process.exitCode = CHAINS_BROKEN;
}

runEntry('restore-replay', main);
