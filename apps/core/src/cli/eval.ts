#!/usr/bin/env node
import { runOfflineEval } from '../evals/index.js';
import { EVAL_USAGE, parseEvalArgs } from './eval-args.js';

/**
 * `pnpm --filter @prometheus/core eval:intake | eval:doc-vlm | eval:essay-review` (ENG-T8 ADR-15): the committed answers of the corpus
 * through the real pipeline, OFFLINE. Reads no environment variable, needs no key, no database and no network. Prints the report as JSON;
 * exit 0 iff every threshold holds, 1 when one does not, 2 for a command it does not have.
 */
async function main(): Promise<void> {
  const args = parseEvalArgs(process.argv.slice(2));
  if (args === undefined) {
    console.error(EVAL_USAGE);
    process.exitCode = 2;
    return;
  }
  const report = await runOfflineEval(args.name, args.corrupt);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.pass ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  process.exitCode = 1;
});
