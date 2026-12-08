#!/usr/bin/env node
import { composeRefundApproval } from '../composition/ops-refund.js';
import { RefundUsageError, parseRefundArgs } from './refund-args.js';

/**
 * `pnpm --filter @prometheus/core ops:refund list | approve <requestId> --operator <id> --ticket OPS-<n>` (TC-20 2.7, TC-21 B-5).
 * INTERIM until M-C2: every cash or card refund waits here for approval, with no human identity beyond the free-text operator and a
 * ticket reference. Exit 0 = applied, 2 = usage error, 3 = refused / not found, 1 = failure. Output carries ids, counts and ages only.
 */
async function main(): Promise<void> {
  const command = parseRefundArgs(process.argv.slice(2));
  const log = (event: Record<string, unknown>) => {
    console.error(JSON.stringify(event));
  };
  const { service, db } = await composeRefundApproval(process.env, log);
  try {
    if (command.action === 'LIST') {
      const rows = await service.list();
      for (const r of rows)
        console.log(
          JSON.stringify({ ...r, amountCents: r.amountCents === null ? null : r.amountCents.toString() }),
        );
      return;
    }
    const out = await service.approve(command.requestId, {
      kind: 'OPS_CLI',
      operator: command.operator,
      ticketRef: command.ticketRef,
    });
    console.log(JSON.stringify(out));
    process.exitCode = out.kind === 'APPROVED' ? 0 : 3;
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof RefundUsageError
      ? error.message
      : error instanceof Error
        ? error.name
        : 'unknown failure',
  );
  process.exitCode = error instanceof RefundUsageError ? 2 : 1;
});
