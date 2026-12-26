// T8 P6-1 item 3: `up` runs the same additive routine as `init`, in the order of ARCHITECT-P6-SPLIT section 3: verify every recorded file, then (only if something is to be added) the "upgrading" intent.
// `up` without --build still answers IMAGES_OUTDATED before anything changes. Here with a fake Docker that records every call; the real thing runs in `init.docker.test.ts` and the upgrade proof.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunOptions } from '../cli/docker.js';
import { SelfhostError } from '../cli/errors.js';
import { LEGACY_V1_VOLUMES, serialiseInitState, type InitState } from '../cli/init-state.js';
import { layoutOf, pathsFor } from '../cli/layout.js';
import { buildManifest, parseInspect } from '../cli/manifest.js';
import { REHEARSAL_EXPLICIT_SETTINGS, Settings, writeSettings } from '../cli/settings.js';
import { loadDeployment, runUp, type UpContext } from '../cli/up.js';
import { SERVICE_TABLE, type TableService } from '../service-table.mjs';
import { dockerRunning, FakeDocker, when, type Responder } from './support/fake-docker.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-up-upgrade-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const PROJECT = 'prometheus-probe-p61-unit';
const FILES =
  'F|secrets_core/app_core_db_password|400|10010:10010|aaaaaaaaaaaaaaaa\nF|secrets_core/http_tls_cert_pem|400|10010:10010|bbbbbbbbbbbbbbbb';
const EPOCH_2030 = String(Math.floor(Date.parse('2030-01-01T00:00:00Z') / 1000));

/** A deployment made at f26a3ae: the format-1 shape, the 14 volumes. */
const OLD: InitState = {
  format: 1,
  generation: 'g1',
  status: 'complete',
  project: PROJECT,
  mode: 'rehearsal',
  edgeMode: 'localhost',
  domain: 'prometheusedu.localhost',
  createdAt: '2026-12-16T00:00:00.000Z',
  completedAt: '2026-12-16T00:01:00.000Z',
  volumes: LEGACY_V1_VOLUMES.rehearsal,
  settingsVersion: 0,
  files: buildManifest(parseInspect(FILES)),
};
const PROBE_ROW: TableService = {
  service: 'probe',
  uid: 10098,
  gid: 10098,
  volumes: [{ name: 'secrets_probe', kind: 'secret', manifest: true, declared: true }],
  reads: [],
  networks: [],
  oneShot: false,
  rehearsalOnly: false,
};
const GROWN = layoutOf([...SERVICE_TABLE, PROBE_ROW]);
const OLD_LABEL = 'f'.repeat(64);

function scenario(recorded: InitState, absent: readonly string[] = [], extra: readonly string[] = []) {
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
        ...REHEARSAL_EXPLICIT_SETTINGS,
      }),
    ),
  );
  // the volumes that EXIST are the old deployment's (the frozen 14); the table of today (and GROWN) has more, and those are what the upgrade adds
  const names = `${LEGACY_V1_VOLUMES.rehearsal
    .filter((v) => !absent.includes(v))
    .concat(extra)
    .map((v) => `${PROJECT}_${v}`)
    .join('\n')}\n`;
  const runs: Responder = (args, options: RunOptions | undefined) => {
    if (args[0] !== 'run') return undefined;
    if (args.join(' ').includes('cat /vol/init_state/init.json'))
      return { stdout: serialiseInitState(recorded) };
    if (options?.input?.includes('Prints what is on the volumes') === true)
      return { stdout: `${FILES}\nC|secrets_core/http_tls_cert_pem|${EPOCH_2030}|core\n` };
    return undefined;
  };
  const docker = new FakeDocker([
    dockerRunning,
    when(['volume', 'ls'], { stdout: names }),
    // every image was built from other sources than the ones on this computer
    (args) => (args[0] === 'image' && args[1] === 'inspect' ? { stdout: `${OLD_LABEL}\n` } : undefined),
    runs,
  ]);
  const ctx: UpContext = {
    docker,
    project: PROJECT,
    paths,
    say: () => undefined,
    probePort: () => Promise.resolve(true),
    portOwner: () => Promise.resolve(undefined),
    now: () => new Date('2026-12-17T00:00:00Z'),
  };
  return { docker, ctx, paths };
}

const refusal = async (run: Promise<unknown>): Promise<SelfhostError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};
const hash = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
/** Calls that CHANGE something: a volume created or removed, a helper that writes (the three added capabilities), a compose call. */
const writes = (docker: FakeDocker): string[][] =>
  docker.calls
    .map((call) => [...call.args])
    .filter(
      (args) =>
        (args[0] === 'volume' && (args[1] === 'create' || args[1] === 'rm')) ||
        args.includes('CHOWN') ||
        args[0] === 'compose' ||
        args[0] === 'build',
    );

describe('[T8-P6-1 item 3] up with an upgrade due and images older than the sources', () => {
  it('IMAGES_OUTDATED comes first: nothing is created, written or started, the settings file is byte for byte the same', async () => {
    const { docker, ctx, paths } = scenario(OLD);
    const before = hash(paths.settings);
    const error = await refusal(
      runUp(
        { ...ctx, additive: { layout: GROWN } },
        { build: false, acceptLowMemory: false, waitTimeoutSeconds: 5 },
      ),
    );
    expect(error.code).toBe('IMAGES_OUTDATED');
    expect(writes(docker)).toEqual([]);
    expect(hash(paths.settings)).toBe(before);
  });

  it('control: with --build the images are not in the way, and the FIRST thing written is the "upgrading" intent (nothing is created before it)', async () => {
    const { docker, ctx } = scenario(OLD);
    const stop = new Error('stopped by the test after the intent');
    await expect(
      runUp(
        {
          ...ctx,
          additive: {
            layout: GROWN,
            afterStep: (step) => {
              if (step === 'upgrade-intent') throw stop;
            },
          },
        },
        { build: true, acceptLowMemory: false, waitTimeoutSeconds: 5 },
      ),
    ).rejects.toBe(stop);
    const changing = writes(docker);
    expect(changing).toHaveLength(1);
    expect(changing[0]?.includes('CHOWN')).toBe(true);
    const intent = docker.calls.find((call) => call.options?.input?.includes('"upgrading"') === true);
    expect(intent).toBeDefined();
    const record = JSON.parse(intent?.options?.input ?? '{}') as InitState;
    // the OLD manifest and the OLD volume set ride along, so a resume verifies the same files and the same losses
    expect(record.files).toEqual(OLD.files);
    expect(record.volumes).toEqual(LEGACY_V1_VOLUMES.rehearsal);
    expect(record.format).toBe(2);
    expect(docker.calls.some((call) => call.args[0] === 'volume' && call.args[1] === 'create')).toBe(false);
  });

  it('control: a recorded file that changed refuses BEFORE the intent: nothing is written at all', async () => {
    const { docker, ctx } = scenario({
      ...OLD,
      files: { ...OLD.files, 'secrets_core/app_core_db_password': 'dddddddddddddddd' },
    });
    const error = await refusal(
      runUp(
        { ...ctx, additive: { layout: GROWN } },
        { build: true, acceptLowMemory: false, waitTimeoutSeconds: 5 },
      ),
    );
    expect(error.code).toBe('FILES_TAMPERED');
    expect(writes(docker)).toEqual([]);
  });

  it('control: a RECORDED volume that is gone (a data volume: Compose would silently start an empty one) refuses before anything, even with --build; with it present the same call goes on', async () => {
    const lost = scenario(OLD, ['caddy_data']);
    const error = await refusal(
      runUp(
        { ...lost.ctx, additive: { layout: GROWN } },
        { build: true, acceptLowMemory: false, waitTimeoutSeconds: 5 },
      ),
    );
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.details).toEqual(['volume caddy_data']);
    expect(writes(lost.docker)).toEqual([]);
    const present = scenario(OLD);
    const stop = new Error('stopped by the test after the intent');
    await expect(
      runUp(
        {
          ...present.ctx,
          additive: {
            layout: GROWN,
            afterStep: () => {
              throw stop;
            },
          },
        },
        { build: true, acceptLowMemory: false, waitTimeoutSeconds: 5 },
      ),
    ).rejects.toBe(stop);
  });

  it('an interrupted upgrade is not "NOT_INITIALISED" for `up` (it finishes it) but is for `status` (it only reports)', async () => {
    const { ctx } = scenario({ ...OLD, format: 2, status: 'upgrading' });
    const error = await refusal(
      runUp(
        { ...ctx, additive: { layout: GROWN } },
        { build: false, acceptLowMemory: false, waitTimeoutSeconds: 5 },
      ),
    );
    expect(error.code).toBe('IMAGES_OUTDATED');
    const reported = await refusal(loadDeployment(ctx));
    expect(reported.code).toBe('SELFHOST_NOT_INITIALISED');
    expect(reported.nextStep).toContain('pnpm selfhost:up');
  });

  it('T8 P6-4: a crash that left an added volume empty and owned by root is not a tampered deployment: only the RECORDED volumes are verified before the upgrade resumes', async () => {
    const { docker, ctx } = scenario({ ...OLD, format: 2, status: 'upgrading' }, [], ['secrets_probe']);
    const stop = new Error('stopped by the test after the intent');
    await expect(
      runUp(
        {
          ...ctx,
          additive: {
            layout: GROWN,
            afterStep: () => {
              throw stop;
            },
          },
        },
        { build: true, acceptLowMemory: false, waitTimeoutSeconds: 5 },
      ),
    ).rejects.toBe(stop);
    const first = docker.calls.find((call) => call.options?.input?.includes('Prints what is on the volumes'));
    expect(first?.args.join(' ')).toContain(`${PROJECT}_secrets_core:`);
    expect(first?.args.join(' ')).not.toContain('secrets_probe');
  });
});
