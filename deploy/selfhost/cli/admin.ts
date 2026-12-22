import { readFileSync, writeFileSync } from 'node:fs';
import type { AdminJobRequest } from './container/admin-job.js';
import { assertDockerUsable } from './docker.js';
import { SelfhostError } from './errors.js';
import { JOB_USERS, JobFailed, openStack, type OpsContext } from './stack.js';

/**
 * `selfhost:admin`: back-office administrators of a self-hosted deployment. The same service as `pnpm ops:admin`, run in a one-shot container next to the database; the files (the enrolment state the
 * admin's browser uses, and the browser's answer) are read and written here. Neither holds a secret: a challenge, public names and a public key.
 */
export type AdminCommand =
  | (Extract<AdminJobRequest['command'], { action: 'ENROLL' }> & { readonly out: string })
  | {
      readonly action: 'ENROLL_FINISH';
      readonly state: string;
      readonly response: string;
      readonly reason: string;
    }
  | Extract<AdminJobRequest['command'], { action: 'SUSPEND' | 'REVOKE_CREDENTIAL' }>;

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    throw new SelfhostError(
      'ADMIN_REFUSED',
      `${path} is not a readable JSON file.`,
      'Give the file the enrolment page produced.',
    );
  }
};

export async function runAdmin(ctx: OpsContext, command: AdminCommand): Promise<void> {
  await assertDockerUsable(ctx.docker);
  const stack = await openStack(ctx);
  if (!(await stack.running()).includes('postgres'))
    throw new SelfhostError(
      'SELFHOST_NOT_RUNNING',
      'The application is not running.',
      'Run pnpm selfhost:up first.',
    );
  const host = `ops.${stack.state.domain}`;
  const request: AdminJobRequest = {
    rpId: host,
    origin: `https://${host}${stack.settings.get('PUBLIC_PORT_SUFFIX') ?? ''}`,
    command:
      command.action === 'ENROLL_FINISH'
        ? {
            action: command.action,
            state: readJson(command.state),
            response: readJson(command.response),
            reason: command.reason,
          }
        : command,
  };
  let lines: Record<string, unknown>[];
  try {
    lines = await stack.job('admin-job', request, JOB_USERS.migrate);
  } catch (error) {
    if (!(error instanceof JobFailed)) throw error;
    throw new SelfhostError('ADMIN_REFUSED', 'The request was refused.', 'Read the line below.', [
      error.stderr,
    ]);
  }
  for (const line of lines) {
    if (command.action === 'ENROLL' && line['state'] !== undefined) {
      writeFileSync(command.out, `${JSON.stringify(line['state'], null, 2)}\n`);
      ctx.say(`Enrolment state written: ${command.out}`);
      ctx.say(
        `Open ${request.origin}/enrol on the administrator's device, give it that file, and finish within its time limit:`,
      );
      ctx.say('  pnpm selfhost:admin finish --state <that file> --response <answer file> --reason "<why>"');
    } else ctx.say(JSON.stringify(line));
  }
}
