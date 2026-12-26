import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { CoreProcess, ROOT, StepFailed, waitFor, type Reply } from './smoke-kit.js';

/** The ops-api of the smoke: its own port, never the public core's. */
export const OPS_PORT = process.env['OPS_API_HTTP_PORT'] ?? '8788';
export const OPS_BASE = `http://127.0.0.1:${OPS_PORT}`;
export const OPS_ENTRY = `${ROOT}apps/core/dist/ops-server.js`;
const CORE_ENTRY = `${ROOT}apps/core/dist/server.js`;
export const OPS_ADMIN_CLI = `${ROOT}apps/core/dist/cli/ops-admin.js`;
/** The relying party and origin of the local profile (the defaults of `loadOpsApiConfig`): the soft authenticator signs for them. */
/** The `__Host-ops_session` value a login response set. */
export function opsSessionOf(headers: Headers): string {
  const line = headers.getSetCookie().find((c) => c.startsWith('__Host-ops_session='));
  if (line === undefined) throw new StepFailed('login set no __Host-ops_session cookie');
  return line.slice('__Host-ops_session='.length).split(';')[0] ?? '';
}

export const OPS_ORIGIN = process.env['OPS_ORIGIN'] ?? 'https://ops.prometheusedu.eu';

function password(name: string, fallback: string): string {
  try {
    return readFileSync(join(process.env['SECRETS_DIR'] ?? join(ROOT, '.secrets'), name), 'utf8').trim();
  } catch {
    return fallback;
  }
}

const pg = (user: string, pw: string): string =>
  `postgres://${user}:${encodeURIComponent(pw)}@${process.env['PG_HOST'] ?? 'localhost'}:${process.env['PG_PORT'] ?? '5432'}/${process.env['PG_DATABASE'] ?? 'prometheus'}`;

/** The environment of the provisioning CLI (`migrator_local`, SET ROLE migrator by the tool) and of the ops-api (`ops_api_server`). */
export const opsAdminCliEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  INFRA_PROFILE: 'local',
  OPS_ADMIN_DATABASE_URL: pg('migrator_local', password('migrator_local_db_password', 'dev_migrator_local')),
});

export const opsApiEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  INFRA_PROFILE: 'local',
  OPS_API_HTTP_PORT: OPS_PORT,
  OPS_API_SERVER_DATABASE_URL: pg(
    'ops_api_server',
    password('ops_api_server_db_password', 'dev_ops_api_server'),
  ),
});

const opsPortInUse = (): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(OPS_PORT) });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

/** The built `ops-server.js` as a child process (a SECOND process next to the public core). */
export class OpsApiProcess {
  private tail = '';
  private readonly proc: ChildProcess;

  private constructor(extraEnv: NodeJS.ProcessEnv) {
    this.proc = spawn(process.execPath, [OPS_ENTRY], {
      cwd: ROOT,
      env: { ...opsApiEnv(), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const keep = (d: Buffer): void => {
      this.tail = (this.tail + d.toString()).slice(-4_000);
    };
    this.proc.stdout?.on('data', keep);
    this.proc.stderr?.on('data', keep);
    // an ops-api that dies mid-run must say why (a bare `fetch failed` in a later step hides the cause)
    this.proc.once('exit', (code) => {
      if (!this.stopped)
        console.error(`[smoke] ops-api exited (code ${code}); last output: ${this.tail.slice(-1_500)}`);
    });
  }
  private stopped = false;

  /** `extraEnv` overrides the smoke's defaults (s8 turns the local fixture exemption on, as the curator's `smoke:t1` does). */
  static async start(extraEnv: NodeJS.ProcessEnv = {}): Promise<OpsApiProcess> {
    if (await opsPortInUse())
      throw new StepFailed(`port ${OPS_PORT} is already in use before the ops-api started`);
    return new OpsApiProcess(extraEnv);
  }

  get output(): string {
    return this.tail;
  }

  async waitHealthy(timeoutMs: number): Promise<void> {
    await waitFor('ops-api /healthz', timeoutMs, async () => {
      if (this.proc.exitCode !== null)
        throw new StepFailed(
          `ops-api exited (code ${this.proc.exitCode}); last output: ${this.tail.slice(-1_500)}`,
        );
      try {
        return (await fetch(`${OPS_BASE}/healthz`)).ok ? true : undefined;
      } catch {
        return undefined;
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.proc.kill();
  }
}

/**
 * The core next to the ops-api, for every stage that signs a step-up (s7, s8, s9): the core confirms each one (T8 P13b), and without it the route answers 403 STEP_UP_REQUIRED.
 * It sweeps every second. One that never gets healthy is stopped here, so its port is free for the next stage.
 */
export async function startStepUpCore(): Promise<CoreProcess> {
  const core = await CoreProcess.start(CORE_ENTRY, '1000');
  try {
    await core.waitHealthy(60_000);
  } catch (error) {
    core.stop();
    throw error;
  }
  return core;
}

export async function opsApi(
  method: string,
  path: string,
  init: { token?: string; body?: unknown } = {},
): Promise<Reply> {
  let res: Response;
  try {
    res = await fetch(`${OPS_BASE}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        // DIAGNOSED (s7.4 / s8 `fetch failed`, cause ECONNRESET): the ops-api's keep-alive socket idles out after 5 s, and this process blocks its event loop in
        // `spawnSync` (docker psql) between requests, so undici cannot see the close and reuses the dead socket. One connection per request avoids the race.
        connection: 'close',
        // ADR-S-T7-08: the session is the `__Host-ops_session` cookie and a state change carries the exact ops origin
        ...(init.token === undefined ? {} : { cookie: `__Host-ops_session=${init.token}` }),
        ...(method === 'GET' ? {} : { origin: OPS_ORIGIN }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  } catch (error) {
    // undici's bare `fetch failed` hides the socket error that explains it (a keep-alive connection the server closed, a refused connect, a reset)
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
    const code = (cause as { code?: string } | undefined)?.code ?? 'no code';
    throw new StepFailed(
      `ops-api ${method} ${path}: ${error instanceof Error ? error.message : String(error)} (cause: ${cause?.name ?? 'none'} ${code} ${cause?.message ?? ''})`,
    );
  }
  const text = await res.text();
  return {
    status: res.status,
    body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
    headers: res.headers,
  };
}
