import { parseArgs } from 'node:util';

/** Parsed `ops:admin` command line (pure). */
export type OpsAdminCommand =
  | {
      readonly action: 'CREATE';
      readonly email: string;
      readonly name: string;
      readonly role: string;
      readonly reason: string;
    }
  | { readonly action: 'ENROLL_START'; readonly email: string; readonly out: string }
  | {
      readonly action: 'ENROLL_FINISH';
      readonly state: string;
      readonly response: string;
      readonly reason: string;
    }
  | { readonly action: 'SUSPEND'; readonly email: string; readonly reason: string }
  | { readonly action: 'REVOKE_CREDENTIAL'; readonly credentialId: string; readonly reason: string };

export class OpsAdminUsageError extends Error {
  override readonly name = 'OpsAdminUsageError';
}

const USAGE = [
  'usage (run as migrator_local; SET ROLE migrator is taken by the tool):',
  '  ops:admin create --email <e> --name <display name> --role SUPER_ADMIN|OPS_MANAGER|WIKI_EDITOR|STUDENT_SUPPORT|FINANCE_ANALYST --reason <why, 3-500 chars>',
  '  ops:admin enroll-start --email <e> --out <state.json>',
  '  ops:admin enroll-finish --state <state.json> --response <registration-response.json> --reason <why>',
  '  ops:admin suspend --email <e> --reason <why>',
  '  ops:admin revoke-credential --credential-id <base64url> --reason <why>',
].join('\n');

export function parseOpsAdminArgs(argv: readonly string[]): OpsAdminCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: {
        email: { type: 'string' },
        name: { type: 'string' },
        role: { type: 'string' },
        out: { type: 'string' },
        state: { type: 'string' },
        response: { type: 'string' },
        reason: { type: 'string' },
        'credential-id': { type: 'string' },
      },
    });
  } catch {
    throw new OpsAdminUsageError(USAGE);
  }
  const [verb, ...extra] = parsed.positionals;
  const v = parsed.values;
  // every provisioning verb that changes something carries the operator's reason (it is the audit row's `reason`)
  const reason =
    v.reason !== undefined && v.reason.trim().length >= 3 && v.reason.length <= 500 ? v.reason : undefined;
  if (extra.length === 0) {
    if (
      verb === 'create' &&
      v.email !== undefined &&
      v.name !== undefined &&
      v.role !== undefined &&
      reason !== undefined
    )
      return { action: 'CREATE', email: v.email, name: v.name, role: v.role, reason };
    if (verb === 'enroll-start' && v.email !== undefined && v.out !== undefined)
      return { action: 'ENROLL_START', email: v.email, out: v.out };
    if (verb === 'enroll-finish' && v.state !== undefined && v.response !== undefined && reason !== undefined)
      return { action: 'ENROLL_FINISH', state: v.state, response: v.response, reason };
    if (verb === 'suspend' && v.email !== undefined && reason !== undefined)
      return { action: 'SUSPEND', email: v.email, reason };
    if (
      verb === 'revoke-credential' &&
      reason !== undefined &&
      v['credential-id'] !== undefined &&
      /^[A-Za-z0-9_-]{16,1400}$/.test(v['credential-id'])
    )
      return { action: 'REVOKE_CREDENTIAL', credentialId: v['credential-id'], reason };
  }
  throw new OpsAdminUsageError(USAGE);
}
