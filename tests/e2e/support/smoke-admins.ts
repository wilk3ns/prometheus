import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import { check, expectStatus, run, sleep, type Reply } from './smoke-kit.js';
import { OPS_ADMIN_CLI, OPS_ORIGIN, opsAdminCliEnv, opsApi, opsSessionOf } from './smoke-ops.js';

type CreationOptions = Parameters<SoftAuthenticator['register']>[0];
type RequestOptions = Parameters<SoftAuthenticator['assert']>[0];

/** An enrolled admin of the smoke: its software passkey and, after `loginAdmins`, its session token. */
export interface SmokeAdmin {
  readonly role: AdminRole;
  readonly auth: SoftAuthenticator;
  token: string;
}

/**
 * Five admins, one per role, created and enrolled through the real provisioning CLI with software authenticators (`ops:admin create`, `enroll-start`, `enroll-finish`), then the
 * dev roles. Shared by the stages that drive the ops-api as a second process (s8, s9). `label` names the stage in the e-mail and in the audited reason.
 */
export function enrollAdmins(label: string): {
  readonly admins: Map<AdminRole, SmokeAdmin>;
  readonly cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), `ops-${label}-`));
  const admins = new Map<AdminRole, SmokeAdmin>();
  run(process.execPath, ['scripts/db.mjs', 'dev-roles']);
  const env = opsAdminCliEnv();
  const cli = (...args: string[]): string => run(process.execPath, [OPS_ADMIN_CLI, ...args], env);
  const reason = `smoke stage ${label} fixture`;
  for (const role of ADMIN_ROLES) {
    const email = `smoke.${label}.${role.toLowerCase()}.${randomUUID().slice(0, 8)}@example.test`;
    const auth = new SoftAuthenticator();
    cli('create', '--email', email, '--name', `Smoke ${role}`, '--role', role, '--reason', reason);
    const stateFile = join(dir, `${role}-state.json`);
    cli('enroll-start', '--email', email, '--out', stateFile);
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { options: CreationOptions };
    const responseFile = join(dir, `${role}-response.json`);
    writeFileSync(responseFile, JSON.stringify(auth.register(state.options, OPS_ORIGIN)));
    cli('enroll-finish', '--state', stateFile, '--response', responseFile, '--reason', reason);
    admins.set(role, { role, auth, token: '' });
  }
  check(admins.size === 5, 'all five roles are enrolled');
  return { admins, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Logs every admin in (the ops-api allows 10 ceremonies per minute per address, and an earlier stage may have used some: a 429 is waited out, not failed). */
export async function loginAdmins(admins: ReadonlyMap<AdminRole, SmokeAdmin>): Promise<void> {
  const throttled = async (call: () => Promise<Reply>): Promise<Reply> => {
    for (let attempt = 0; ; attempt += 1) {
      const reply = await call();
      if (reply.status !== 429 || attempt >= 8) return reply;
      await sleep(10_000);
    }
  };
  for (const admin of admins.values()) {
    const options = expectStatus(
      await throttled(() => opsApi('POST', '/api/v1/admin/auth/login/options')),
      200,
      'login options',
    );
    const assertion = admin.auth.assert(options.body as unknown as RequestOptions, OPS_ORIGIN);
    const verify = expectStatus(
      await throttled(() => opsApi('POST', '/api/v1/admin/auth/login/verify', { body: { assertion } })),
      200,
      'login',
    );
    admin.token = opsSessionOf(verify.headers);
  }
}

/** The step-up of the browser: `/step-up/options` for the payload, the assertion, then the route. `stage: 'options'` means the preflight refused before any challenge existed. */
export async function stepUpAs(
  admin: SmokeAdmin,
  method: string,
  path: string,
  action: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown>; stage: 'options' | 'route' }> {
  const options = await opsApi('POST', '/api/v1/admin/step-up/options', {
    token: admin.token,
    body: { action_type: action, payload },
  });
  if (options.status !== 200) return { status: options.status, body: options.body, stage: 'options' };
  const assertion = admin.auth.assert(options.body as unknown as RequestOptions, OPS_ORIGIN);
  const res = await opsApi(method, path, { token: admin.token, body: { payload, assertion } });
  return { status: res.status, body: res.body, stage: 'route' };
}
