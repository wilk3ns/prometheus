#!/usr/bin/env node
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { loadProdCoreConfig } from '@prometheus/config';
import { ErasuresExportUnreadable, parsePayload } from '@prometheus/erasures-export';
import { openSecrets } from '@prometheus/infra-adapters/file-secrets';
import { runEntry } from '@prometheus/boot';
import { coreSecretNames } from './composition/prod-secrets.js';
import { RestoreReplayRefused, runRestoreReplay } from './composition/restore-replay.js';

/**
 * One run and exit, in a one-shot container of the `core` image after the database was restored and the administrator opened the restore window: `selfhost:restore` runs it, on Azure the manual job
 * `restore-replay`. It reads the exports of the erasure ledger itself, with standard input closed, and prints one JSON line per thing done. Exit 0: applied and verified, `{"done":true}`. Every other
 * end leaves the window open, so nothing serves the database and the run can be repeated.
 */
const EXIT = {
  /** The compliance records of the restored data do not verify. */
  CHAINS_BROKEN: 3,
  ERASURES_EXPORT_MISSING: 4,
  ERASURES_EXPORT_STALE: 5,
  RESTORE_WINDOW_CLOSED: 6,
  ERASURES_EXPORT_UNREADABLE: 7,
} as const;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'accept-missing-erasures': { type: 'boolean', default: false },
      'accept-stale-erasures': { type: 'boolean', default: false },
      /** Tests only: the payload of an export on standard input instead of the exports. */
      stdin: { type: 'boolean', default: false },
    },
  });
  const config = loadProdCoreConfig(process.env);
  if (values.stdin && config.deployment.vendorMode === 'live')
    throw new Error('--stdin is for tests: a live restore reads the exports');
  const secrets = openSecrets(config.secrets, coreSecretNames(config));
  const emit = (line: Record<string, unknown>): void => console.log(JSON.stringify(line));
  try {
    const verified = await runRestoreReplay(
      config,
      secrets,
      {
        acceptMissing: values['accept-missing-erasures'],
        acceptStale: values['accept-stale-erasures'],
        ...(values.stdin ? { given: parsePayload(await text(process.stdin)) } : {}),
      },
      emit,
    );
    if (verified) emit({ done: true });
    else process.exitCode = EXIT.CHAINS_BROKEN;
  } catch (error) {
    if (!(error instanceof RestoreReplayRefused || error instanceof ErasuresExportUnreadable)) throw error;
    emit({ refused: error.code, detail: error.message });
    process.exitCode = EXIT[error.code];
  }
}

runEntry('restore-replay', main);
