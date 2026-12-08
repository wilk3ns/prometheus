import { parseArgs } from 'node:util';

/** Parsed `ops:refund` command line (pure). INTERIM (M-A3 to M-C2): migration 0020 drops the SQL function behind `approve`. */
export type RefundCommand =
  | { readonly action: 'LIST' }
  | {
      readonly action: 'APPROVE';
      readonly requestId: string;
      readonly operator: string;
      readonly ticketRef: string;
    };

export class RefundUsageError extends Error {
  override readonly name = 'RefundUsageError';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The same patterns the SQL function enforces (`approved_by_operator`, `ticket_ref`): an early, readable refusal. */
const OPERATOR = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const TICKET = /^OPS-[0-9]{1,8}$/;

const USAGE = [
  'usage:',
  '  ops:refund list',
  '  ops:refund approve <requestId> --operator <id> --ticket OPS-<n>',
].join('\n');

export function parseRefundArgs(argv: readonly string[]): RefundCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: { operator: { type: 'string' }, ticket: { type: 'string' } },
    });
  } catch {
    throw new RefundUsageError(USAGE);
  }
  const [verb, requestId, ...extra] = parsed.positionals;
  if (verb === 'list' && requestId === undefined) return { action: 'LIST' };
  const { operator, ticket } = parsed.values;
  if (
    verb !== 'approve' ||
    extra.length > 0 ||
    requestId === undefined ||
    !UUID.test(requestId) ||
    operator === undefined ||
    !OPERATOR.test(operator) ||
    ticket === undefined ||
    !TICKET.test(ticket)
  )
    throw new RefundUsageError(USAGE);
  return { action: 'APPROVE', requestId, operator, ticketRef: ticket };
}
