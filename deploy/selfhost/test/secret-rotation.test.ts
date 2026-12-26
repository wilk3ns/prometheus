// T8 P17.0 (R2C2-MEDIUM-4): regression tests of the two rotation fixes of the R2 gate, with a fake Docker that records every call. The real rotations run in `backup-restore.docker.test.ts`.
//   R2-H-2  a rotation that could not bring the services back is refused BEFORE it writes or removes anything
//   R2-M-4  `resume` of the administrator's password with the stack down changes the password IN the cluster before it is recorded as done
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  INIT_STATE_FORMAT,
  parseInitState,
  serialiseInitState,
  type InitState,
  type PendingRotation,
} from '../cli/init-state.js';
import { LAYOUT, pathsFor, volumesFor } from '../cli/layout.js';
import { buildManifest, parseInspect } from '../cli/manifest.js';
import { runSecret, type SecretContext } from '../cli/secret.js';
import { SETTINGS_MIGRATIONS, latestSettingsVersion } from '../cli/settings-migrations.js';
import { ERASURES_SETTING, REHEARSAL_EXPLICIT_SETTINGS, Settings, writeSettings } from '../cli/settings.js';
import { dockerRunning, FakeDocker, type RecordedCall } from './support/fake-docker.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-secret-rotation-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const PROJECT = 'prometheus-probe-p170-unit';
/** The recorded files of the two secrets under test, each with the owner the service table gives its volume. */
const FILES = [
  ['secrets_migrate', 'pg_admin_password'],
  ['secrets_pg', 'pg_admin_password'],
  ['secrets_migrate', 'app_core_db_password'],
  ['secrets_core', 'app_core_db_password'],
]
  .map(([volume = '', file = '']) => {
    const owner = LAYOUT.owners[volume];
    if (owner === undefined) throw new Error(`no owner for ${volume}`);
    return `F|${volume}/${file}|400|${String(owner.uid)}:${String(owner.gid)}|aaaaaaaaaaaaaaaa`;
  })
  .join('\n');

function deployment(options: { readonly running: readonly string[]; readonly rotation?: PendingRotation }) {
  const paths = pathsFor(PROJECT, join(work, String(Math.random()).slice(2)));
  writeSettings(
    paths.settings,
    new Settings(
      Object.entries({
        SELFHOST_MODE: 'rehearsal',
        PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
        EDGE_MODE: 'localhost',
        EDGE_HTTPS_PORT: '443',
        EDGE_HTTP_PORT: '80',
        PUBLIC_PORT_SUFFIX: '',
        MAILPIT_PORT: '8825',
        BREAKER_UAH_PER_EUR: '45',
        [ERASURES_SETTING]: work,
        ...REHEARSAL_EXPLICIT_SETTINGS,
      }),
    ),
  );
  let record: InitState = {
    format: INIT_STATE_FORMAT,
    generation: 'g1',
    status: 'complete',
    project: PROJECT,
    mode: 'rehearsal',
    edgeMode: 'localhost',
    domain: 'prometheusedu.localhost',
    createdAt: '2026-12-16T00:00:00.000Z',
    completedAt: '2026-12-16T00:01:00.000Z',
    volumes: volumesFor('rehearsal'),
    settingsVersion: latestSettingsVersion(SETTINGS_MIGRATIONS),
    files: buildManifest(parseInspect(FILES)),
    erasuresExportDir: work,
    ...(options.rotation === undefined ? {} : { rotation: options.rotation }),
  };
  const docker = new FakeDocker([
    dockerRunning,
    (args) =>
      args[0] === 'volume' && args[1] === 'ls'
        ? {
            stdout: volumesFor('rehearsal')
              .map((v) => `${PROJECT}_${v}`)
              .join('\n'),
          }
        : undefined,
    // every image was built from other sources than the ones on this computer
    (args) => (args[0] === 'image' && args[1] === 'inspect' ? { stdout: `${'f'.repeat(64)}\n` } : undefined),
    (args, run) => {
      if (args[0] !== 'run') return undefined;
      const line = args.join(' ');
      if (line.includes('cat /vol/init_state/init.json')) return { stdout: serialiseInitState(record) };
      if (line.includes('mv -f /vol/init_state/.tmp-init'))
        record = parseInitState(run?.input ?? '') ?? record;
      return run?.input?.includes('Prints what is on the volumes') === true ? { stdout: FILES } : undefined;
    },
    (args) =>
      args[0] === 'compose' && args.includes('ps')
        ? {
            stdout: options.running
              .map((service) => JSON.stringify({ Service: service, State: 'running' }))
              .join('\n'),
          }
        : undefined,
  ]);
  const ctx: SecretContext = {
    docker,
    project: PROJECT,
    paths,
    say: () => undefined,
    now: () => new Date('2026-12-25T00:00:00Z'),
    probePort: () => Promise.resolve(true),
    portOwner: () => Promise.resolve(undefined),
  };
  return { docker, ctx, recorded: (): InitState => record };
}

/** The calls that change something: a helper that may write, and every compose call that is not a question. */
const changes = (docker: FakeDocker): RecordedCall[] =>
  docker.calls.filter(
    ({ args }) =>
      args.includes('CHOWN') ||
      (args[0] === 'volume' && args[1] !== 'ls') ||
      args[0] === 'build' ||
      (args[0] === 'compose' && !args.includes('ps') && !args.includes('config')),
  );
const altersAdministrator = ({ options }: RecordedCall): boolean =>
  options?.input?.includes('ALTER ROLE postgres PASSWORD') === true;

describe('[T8 P17.0][R2-H-2] a rotation whose services could not come back changes nothing', () => {
  it('images older than the sources: refused with IMAGES_OUTDATED; nothing is written, nothing is removed, nothing is pending', async () => {
    const { docker, ctx, recorded } = deployment({ running: ['postgres', 'core'] });
    await expect(runSecret(ctx, { action: 'rotate', name: 'app_core_db_password' })).rejects.toMatchObject({
      code: 'IMAGES_OUTDATED',
    });
    expect(changes(docker)).toEqual([]);
    expect(recorded().rotation).toBeUndefined();
  });
});

describe('[T8 P17.0][R2-M-4] resume of the administrator password with the stack down', () => {
  it.each(['staged', 'written'] as const)(
    'stopped at `%s`: ALTER ROLE runs in the cluster, which is started for it and stopped again, BEFORE the change is recorded as done',
    async (phase) => {
      const { docker, ctx, recorded } = deployment({
        running: [],
        rotation: { name: 'pg_admin_password', phase, startedAt: '2026-12-24T00:00:00.000Z' },
      });
      await runSecret(ctx, { action: 'resume' });
      const at = (found: (call: RecordedCall) => boolean): number => docker.calls.findIndex(found);
      const compose =
        (...words: string[]) =>
        ({ args }: RecordedCall): boolean =>
          args[0] === 'compose' && words.every((word) => args.includes(word));
      const started = at(compose('up', '--no-deps', 'postgres'));
      const altered = at(altersAdministrator);
      const stopped = at(compose('rm', 'postgres'));
      const done = docker.calls.findIndex(({ args, options }) => {
        if (!args.join(' ').includes('mv -f /vol/init_state/.tmp-init')) return false;
        return parseInitState(options?.input ?? '')?.rotation === undefined;
      });
      expect(started).toBeGreaterThan(-1);
      expect(altered).toBeGreaterThan(started);
      expect(stopped).toBeGreaterThan(altered);
      expect(done).toBeGreaterThan(altered);
      expect(recorded().rotation).toBeUndefined();
    },
  );

  it('CONTROL: another secret resumed the same way writes its files and never touches the administrator', async () => {
    const { docker, ctx, recorded } = deployment({
      running: [],
      rotation: { name: 'app_core_db_password', phase: 'staged', startedAt: '2026-12-24T00:00:00.000Z' },
    });
    await runSecret(ctx, { action: 'resume' });
    expect(changes(docker).length).toBeGreaterThan(0);
    expect(docker.calls.some(altersAdministrator)).toBe(false);
    expect(recorded().rotation).toBeUndefined();
  });
});
