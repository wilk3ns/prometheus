#!/usr/bin/env node
import { composeObligationResolver } from '../composition/ops-cli.js';
import { UsageError, execute, parseResolveArgs } from './resolve-args.js';

/**
 * `pnpm --filter @prometheus/core ops:resolve-obligation -- --claim|--abort-claim|--settle ...` (ENG-T4 §4.4, R-2 /
 * R-6 / R-7 / R-11 / M-s). Connects via OPS_DATABASE_URL as a member of `ops_admin`; every command is audited in
 * `commerce.settlement_resolution_audit`. Exit 0 = applied, 2 = usage error, 3 = refused by a rule, 1 = failure.
 */
async function main(): Promise<void> {
  const command = parseResolveArgs(process.argv.slice(2));
  const log = (event: Record<string, unknown>) => {
    console.error(JSON.stringify(event));
  };
  const { resolver, db } = await composeObligationResolver(process.env, log);
  try {
    const outcome = await execute(command, resolver);
    console.log(JSON.stringify(outcome));
    const ok = typeof outcome === 'object' && outcome !== null && 'ok' in outcome && outcome.ok === true;
    process.exitCode = ok ? 0 : 3;
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  // a usage message is ours (it never echoes input); anything else is reported by class only, never by message
  console.error(
    error instanceof UsageError ? error.message : error instanceof Error ? error.name : 'unknown failure',
  );
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
