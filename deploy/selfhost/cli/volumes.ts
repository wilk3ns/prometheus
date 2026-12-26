import { runOrThrow, type Docker } from './docker.js';
import { parseInitState, serialiseInitState, type InitState } from './init-state.js';
import { containerScript, runHelper } from './helper.js';
import { parseInspect, type Inspected } from './manifest.js';
import { volumeName } from './layout.js';

/**
 * The deployment's named volumes as the CLI sees them: create them with the labels Compose expects (so Compose never warns and `down` knows them), say which exist, read and write the
 * init state, and inspect what is on them. Nothing here ever returns a secret value.
 */
export class StackVolumes {
  constructor(
    private readonly docker: Docker,
    readonly project: string,
    /** The image the helpers run on (it has `sh`, `openssl` and GNU coreutils: the pinned Postgres image). */
    private readonly helperImage: string,
  ) {}

  async existing(): Promise<ReadonlySet<string>> {
    const out = await runOrThrow(this.docker, [
      'volume',
      'ls',
      '--filter',
      `label=com.docker.compose.project=${this.project}`,
      '--format',
      '{{.Name}}',
    ]);
    const prefix = `${this.project}_`;
    return new Set(
      out
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter((name) => name.startsWith(prefix))
        .map((name) => name.slice(prefix.length)),
    );
  }

  /** A volume of this project's name but without its label (a leftover of something else) is reported by name, never adopted. */
  async unlabelled(volumes: readonly string[]): Promise<string[]> {
    const out = await runOrThrow(this.docker, ['volume', 'ls', '--format', '{{.Name}}']);
    const all = new Set(out.split(/\r?\n/).map((name) => name.trim()));
    const labelled = await this.existing();
    return volumes.filter((volume) => all.has(volumeName(this.project, volume)) && !labelled.has(volume));
  }

  async create(volume: string): Promise<void> {
    await runOrThrow(this.docker, [
      'volume',
      'create',
      '--label',
      `com.docker.compose.project=${this.project}`,
      '--label',
      `com.docker.compose.volume=${volume}`,
      volumeName(this.project, volume),
    ]);
  }

  async remove(volumes: readonly string[]): Promise<void> {
    if (volumes.length === 0) return;
    await runOrThrow(this.docker, [
      'volume',
      'rm',
      ...volumes.map((volume) => volumeName(this.project, volume)),
    ]);
  }

  async readState(): Promise<InitState | undefined> {
    if (!(await this.existing()).has('init_state')) return undefined;
    const result = await runHelper(this.docker, {
      project: this.project,
      image: this.helperImage,
      entrypoint: 'sh',
      args: ['-c', 'cat /vol/init_state/init.json 2>/dev/null || true'],
      mounts: [{ volume: 'init_state', readOnly: true }],
      writes: false,
    });
    if (result.code !== 0) throw new Error(`reading init_state failed: ${result.stderr.trim()}`);
    return parseInitState(result.stdout);
  }

  async writeState(state: InitState): Promise<void> {
    const result = await runHelper(this.docker, {
      project: this.project,
      image: this.helperImage,
      entrypoint: 'sh',
      args: [
        '-c',
        'umask 077 && cat > /vol/init_state/.tmp-init && chmod 0444 /vol/init_state/.tmp-init && mv -f /vol/init_state/.tmp-init /vol/init_state/init.json',
      ],
      mounts: [{ volume: 'init_state', readOnly: false }],
      input: serialiseInitState(state),
      writes: true,
    });
    if (result.code !== 0) throw new Error(`writing init_state failed: ${result.stderr.trim()}`);
  }

  /** What is on the given volumes (read-only mounts, no value ever printed). */
  async inspect(volumes: readonly string[]): Promise<Inspected> {
    const present = await this.existing();
    const result = await runHelper(this.docker, {
      project: this.project,
      image: this.helperImage,
      entrypoint: 'sh',
      args: ['-s'],
      mounts: volumes.filter((volume) => present.has(volume)).map((volume) => ({ volume, readOnly: true })),
      input: containerScript('inspect.sh'),
      writes: false,
    });
    if (result.code !== 0) throw new Error(`inspecting the volumes failed: ${result.stderr.trim()}`);
    return parseInspect(result.stdout);
  }
}
