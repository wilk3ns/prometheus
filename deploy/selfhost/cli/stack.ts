import { bundleContainerScript, type ContainerScript } from './bundle.js';
import { composeRunOptions } from './compose.js';
import type { CommandResult, DockerStreams } from './docker.js';
import { SelfhostError } from './errors.js';
import { settingKey } from './images.js';
import type { InitState } from './init-state.js';
import { PKI_VOLUME, composeHead, volumeName, type Paths } from './layout.js';
import { lastLines } from './redact.js';
import type { Settings } from './settings.js';
import { loadDeployment, parsePs } from './up.js';
import type { StackVolumes } from './volumes.js';

/** The services that write: stopped while a backup is taken, so the database and the object store are one moment. */
export const WRITERS: readonly string[] = ['edge', 'web-ssr', 'core', 'ops-api', 'curator', 'doc-sandbox'];

export interface OpsContext {
  readonly docker: DockerStreams;
  readonly project: string;
  readonly paths: Paths;
  readonly say: (line: string) => void;
  readonly now?: () => Date;
}

export interface OpenStack {
  readonly state: InitState;
  readonly settings: Settings;
  readonly volumes: StackVolumes;
  /** `docker compose <args>` of this deployment; a failure is thrown with its last lines. */
  compose(args: readonly string[], input?: string): Promise<CommandResult>;
  /** `compose`, whose exit status the caller judges. */
  tryCompose(args: readonly string[], input?: string): Promise<CommandResult>;
  /** The services that have a running container. */
  running(): Promise<string[]>;
  /** SQL as the cluster administrator through the database's own local socket (no password travels); unaligned rows, `|` between columns. */
  psql(sql: string): Promise<string[]>;
  /** A job of `container/` on the stack's data network, with one secret volume and the public certificates. Returns its JSON lines. */
  job(name: ContainerScript, request: unknown, as: JobUser): Promise<Record<string, unknown>[]>;
}

export interface JobUser {
  readonly uid: number;
  readonly volume: string;
}

export const JOB_USERS = {
  core: { uid: 10010, volume: 'secrets_core' },
  migrate: { uid: 10014, volume: 'secrets_migrate' },
} as const satisfies Record<string, JobUser>;

export class JobFailed extends Error {
  override readonly name = 'JobFailed';
  constructor(
    readonly code: number,
    readonly stderr: string,
  ) {
    super(`a job ended with ${String(code)}: ${stderr}`);
  }
}

export async function openStack(ctx: OpsContext): Promise<OpenStack> {
  const { settings, state, volumes } = await loadDeployment(ctx);
  return stackOf(ctx, settings, state, volumes);
}

export function stackOf(
  ctx: OpsContext,
  settings: Settings,
  state: InitState,
  volumes: StackVolumes,
): OpenStack {
  const head = composeHead(ctx.project, state.mode, ctx.paths.settings);
  const tryCompose = (args: readonly string[], input?: string): Promise<CommandResult> =>
    ctx.docker.run([...head, ...args], {
      ...composeRunOptions(state.mode, settings),
      ...(input === undefined ? {} : { input }),
    });
  const compose = async (args: readonly string[], input?: string): Promise<CommandResult> => {
    const result = await tryCompose(args, input);
    if (result.code !== 0)
      throw new Error(
        `docker compose ${args.slice(0, 3).join(' ')} failed (exit ${String(result.code)}): ${lastLines(result.stderr, 6).join(' / ')}`,
      );
    return result;
  };
  return {
    state,
    settings,
    volumes,
    compose,
    tryCompose,
    async running() {
      const ps = await compose(['ps', '--all', '--format', 'json']);
      return parsePs(ps.stdout)
        .filter((row) => row.State === 'running')
        .map((row) => row.Service ?? '');
    },
    async psql(sql) {
      const result = await compose(
        [
          'exec',
          '-T',
          'postgres',
          'psql',
          '-U',
          'postgres',
          '-d',
          'prometheus',
          '-X',
          '-q',
          '-A',
          '-t',
          '-v',
          'ON_ERROR_STOP=1',
        ],
        sql,
      );
      return result.stdout.split(/\r?\n/).filter((line) => line !== '');
    },
    async job(name, request, as) {
      const image = settings.get(settingKey('migrate'));
      if (image === undefined || image === '')
        throw new SelfhostError(
          'SELFHOST_NOT_INITIALISED',
          'This deployment has never been started.',
          'Run pnpm selfhost:up first.',
        );
      const result = await ctx.docker.run(
        [
          'run',
          '--rm',
          '-i',
          '--network',
          `${ctx.project}_data`,
          '--read-only',
          '--tmpfs',
          '/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges:true',
          '--user',
          `${String(as.uid)}:${String(as.uid)}`,
          '--label',
          `com.prometheus.selfhost.helper=${ctx.project}`,
          '-v',
          `${volumeName(ctx.project, as.volume)}:/run/prometheus/secrets:ro`,
          '-v',
          `${volumeName(ctx.project, PKI_VOLUME)}:/run/prometheus/pki:ro`,
          '--entrypoint',
          'node',
          image,
          '-',
        ],
        { input: await bundleContainerScript(name, request) },
      );
      const lines = result.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      if (result.code !== 0) throw new JobFailed(result.code, lastLines(result.stderr, 6).join(' / '));
      return lines;
    },
  };
}
