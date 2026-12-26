import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommandResult, Docker } from './docker.js';
import { CONTAINER_SCRIPTS, volumeName } from './layout.js';

/**
 * Short-lived helper containers: the only place key material is made or read. Every one runs with no network, a read-only root, every capability dropped (only the three a root needs to set an owner
 * and a mode on files it does not own are added back when it writes), no new privileges, and is removed when it ends. Scripts and the secret generator travel on standard input, so nothing is
 * written to the Windows disk. A helper's output names files and actions; it never prints a value.
 */
export type HelperMount =
  | {
      /** The volume's short name (`secrets_core`); the project prefix is added here. */
      readonly volume: string;
      readonly readOnly: boolean;
    }
  | {
      /** A folder of this computer that exists, seen as `/vol/<as>`. */
      readonly hostDir: string;
      readonly as: string;
      readonly readOnly: boolean;
    };

export interface HelperSpec {
  readonly project: string;
  readonly image: string;
  readonly entrypoint: 'sh' | 'node';
  /** Arguments after the entrypoint (`-s` for a script on stdin, `-c <text>`, or `-` for node). */
  readonly args: readonly string[];
  readonly mounts: readonly HelperMount[];
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  /** True for a helper that writes files it does not own (needs CHOWN, FOWNER and DAC_OVERRIDE); false for a reader. */
  readonly writes: boolean;
  /** `<uid>:<gid>`: root unless the point is what another user can do. */
  readonly user?: string;
}

export const HELPER_LABEL = 'com.prometheus.selfhost.helper';

const mountArguments = (project: string, mount: HelperMount): string[] =>
  'volume' in mount
    ? ['-v', `${volumeName(project, mount.volume)}:/vol/${mount.volume}${mount.readOnly ? ':ro' : ''}`]
    : [
        '--mount',
        `type=bind,source=${mount.hostDir},target=/vol/${mount.as}${mount.readOnly ? ',readonly' : ''}`,
      ];

export function helperArguments(spec: HelperSpec): string[] {
  return [
    'run',
    '--rm',
    '-i',
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,mode=1777,size=64m',
    '--cap-drop',
    'ALL',
    // a reader must still READ 0400 files that belong to other uids (root without a capability cannot); a writer also changes owner and mode
    ...(spec.writes
      ? ['--cap-add', 'CHOWN', '--cap-add', 'FOWNER', '--cap-add', 'DAC_OVERRIDE']
      : ['--cap-add', 'DAC_READ_SEARCH']),
    '--security-opt',
    'no-new-privileges:true',
    '--pids-limit',
    '128',
    '--memory',
    '512m',
    '--user',
    spec.user ?? '0:0',
    '--label',
    `${HELPER_LABEL}=${spec.project}`,
    ...Object.entries(spec.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    ...spec.mounts.flatMap((mount) => mountArguments(spec.project, mount)),
    '--entrypoint',
    spec.entrypoint,
    spec.image,
    ...spec.args,
  ];
}

export function runHelper(docker: Docker, spec: HelperSpec): Promise<CommandResult> {
  return docker.run(helperArguments(spec), {
    ...(spec.input === undefined ? {} : { input: spec.input }),
    timeoutMs: 5 * 60_000,
  });
}

/** A script of `container/` as text (read from the repository on each call: scripts are code, not data). */
export const containerScript = (name: string): string => readFileSync(join(CONTAINER_SCRIPTS, name), 'utf8');
