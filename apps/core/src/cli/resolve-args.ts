import { parseArgs } from 'node:util';
import {
  RESOLUTIONS,
  SETTLE_NOTE_CODES,
  type Resolution,
  type SettleArgs,
  type SettleNoteCode,
} from '../modules/commerce/index.js';

/** Parsed `ops:resolve-obligation` command line (pure: no I/O, easy to test). */
export type ResolveCommand =
  | { readonly action: 'CLAIM' | 'ABORT_CLAIM'; readonly obligationId: string; readonly operator: string }
  | {
      readonly action: 'SETTLE';
      readonly obligationId: string;
      readonly operator: string;
      readonly args: SettleArgs;
    };

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const USAGE = [
  'usage:',
  '  resolve-obligation --claim        --obligation <uuid> --operator <id>',
  '  resolve-obligation --abort-claim  --obligation <uuid> --operator <id>',
  '  resolve-obligation --settle       --obligation <uuid> --operator <id> --resolution <R> --external-ref <ref>',
  '                     --note-code <N> [--ticket-ref OPS-<n>] [--payee-verified-same-as-payer]',
].join('\n');

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T {
  const hit = allowed.find((a) => a === value);
  if (hit === undefined) throw new UsageError(`${flag} must be one of: ${allowed.join(', ')}\n${USAGE}`);
  return hit;
}

export function parseResolveArgs(argv: readonly string[]): ResolveCommand {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        claim: { type: 'boolean' },
        'abort-claim': { type: 'boolean' },
        settle: { type: 'boolean' },
        obligation: { type: 'string' },
        operator: { type: 'string' },
        resolution: { type: 'string' },
        'external-ref': { type: 'string' },
        'note-code': { type: 'string' },
        'ticket-ref': { type: 'string' },
        'payee-verified-same-as-payer': { type: 'boolean' },
      },
    }));
  } catch (error) {
    // never the parser's own message: it quotes the offending token, and an operator may have pasted a bank string
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'bad';
    throw new UsageError(`unusable command line (${code})\n${USAGE}`);
  }
  const modes = [values.claim, values['abort-claim'], values.settle].filter((m) => m === true).length;
  if (modes !== 1) throw new UsageError(`exactly one of --claim, --abort-claim, --settle\n${USAGE}`);
  const obligationId = values.obligation;
  if (obligationId === undefined || !UUID.test(obligationId))
    throw new UsageError(`--obligation must be a uuid\n${USAGE}`);
  const operator = values.operator;
  if (operator === undefined || operator === '') throw new UsageError(`--operator is required\n${USAGE}`);
  if (values.claim === true || values['abort-claim'] === true) {
    const stray = [
      'resolution',
      'external-ref',
      'note-code',
      'ticket-ref',
      'payee-verified-same-as-payer',
    ].find((k) => (values as Record<string, unknown>)[k] !== undefined);
    if (stray !== undefined) throw new UsageError(`--${stray} is only valid with --settle\n${USAGE}`);
    return { action: values.claim === true ? 'CLAIM' : 'ABORT_CLAIM', obligationId, operator };
  }
  const resolution: Resolution = oneOf(values.resolution, RESOLUTIONS, '--resolution');
  const noteCode: SettleNoteCode = oneOf(values['note-code'], SETTLE_NOTE_CODES, '--note-code');
  const externalRef = values['external-ref'];
  if (externalRef === undefined) throw new UsageError(`--external-ref is required\n${USAGE}`);
  return {
    action: 'SETTLE',
    obligationId,
    operator,
    args: {
      resolution,
      externalRef,
      noteCode,
      ticketRef: values['ticket-ref'],
      payeeVerifiedSameAsPayer: values['payee-verified-same-as-payer'] === true,
    },
  };
}

/** Dispatches a parsed command to the resolver (the CLI entry and the tests share this). */
export async function execute(
  command: ResolveCommand,
  resolver: {
    claim(id: string, op: string): Promise<unknown>;
    abortClaim(id: string, op: string): Promise<unknown>;
    settle(id: string, op: string, args: SettleArgs): Promise<unknown>;
  },
): Promise<unknown> {
  switch (command.action) {
    case 'CLAIM':
      return resolver.claim(command.obligationId, command.operator);
    case 'ABORT_CLAIM':
      return resolver.abortClaim(command.obligationId, command.operator);
    case 'SETTLE':
      return resolver.settle(command.obligationId, command.operator, command.args);
  }
}
