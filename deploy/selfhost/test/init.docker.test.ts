// T8 P5c: `selfhost:init` against REAL Docker. Only objects named `prometheus-probe-p8b-*` are created (volumes, and the helper containers, which remove themselves) and every one is removed by exact name at the end.
//   pnpm test:selfhost            (needs Docker Desktop running; about 10 minutes: every scenario is a real init)
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerCli } from '../cli/docker.js';
import { sweepStaleProbes } from './probe-sweep.js';
import { SelfhostError } from '../cli/errors.js';
import { runHelper } from '../cli/helper.js';
import { runInit, type InitContext, type InitStep } from '../cli/init.js';
import { EVERY_VOLUME, MANIFEST_VOLUMES, postgresImage, pathsFor } from '../cli/layout.js';
import { buildManifest, judgeManifest, reportExpiry } from '../cli/manifest.js';
import { assertFilesIntact } from '../cli/up.js';
import { StackVolumes } from '../cli/volumes.js';

const docker = new DockerCli();
const work = mkdtempSync(join(tmpdir(), 'selfhost-init-docker-'));
const created = new Set<string>();

const lines = (): { said: string[]; say: (line: string) => void } => {
  const said: string[] = [];
  return { said, say: (line) => said.push(line) };
};

function context(
  project: string,
  extra: Partial<InitContext> = {},
): { ctx: InitContext; said: string[]; volumes: StackVolumes } {
  created.add(project);
  const { said, say } = lines();
  const paths = pathsFor(project, work);
  return {
    ctx: { docker, project, paths, say, ...extra },
    said,
    volumes: new StackVolumes(docker, project, postgresImage()),
  };
}

async function purge(project: string): Promise<void> {
  const volumes = new StackVolumes(docker, project, postgresImage());
  const present = await volumes.existing();
  await volumes.remove(EVERY_VOLUME.filter((volume) => present.has(volume)));
}

// a killed earlier run leaves its volumes: sweep them (exact prefix) before this run makes its own
beforeAll(() => sweepStaleProbes('prometheus-probe-p8b-in-'));

afterAll(async () => {
  for (const project of created) await purge(project);
  rmSync(work, { recursive: true, force: true });
});

/** A root helper over the project's volumes (read-write: this is how a test plays the part of a person tampering with them). */
async function tamper(project: string, volumeNames: readonly string[], script: string): Promise<string> {
  const result = await runHelper(docker, {
    project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', script],
    mounts: volumeNames.map((volume) => ({ volume, readOnly: false })),
    writes: true,
  });
  if (result.code !== 0) throw new Error(`tamper failed: ${result.stderr}`);
  return result.stdout;
}

async function secretValues(project: string): Promise<string[]> {
  const out = await tamper(
    project,
    ['secrets_core', 'secrets_migrate', 'secrets_valkey', 'secrets_minio'],
    'for f in $(find /vol -type f ! -name "*pem" ! -name "*.crt" ! -name "*.key"); do cat "$f"; echo; done',
  );
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= 20);
}

const refused = async (run: Promise<unknown>): Promise<SelfhostError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};

describe('[T8-P5c] init on real Docker: labelled volumes, secrets, two CAs, state, idempotence', () => {
  const project = 'prometheus-probe-p8b-in-main';
  const { ctx, said, volumes } = context(project);

  it('a first init creates labelled volumes, secrets with the right owner and mode, two CAs and eight certificates, and records mode and domain', async () => {
    const outcome = await runInit(ctx, {});
    expect(outcome.changed).toBe(true);
    expect(outcome.state).toMatchObject({
      status: 'complete',
      mode: 'rehearsal',
      edgeMode: 'localhost',
      domain: 'prometheusedu.localhost',
    });
    const present = await volumes.existing();
    for (const volume of [
      'init_state',
      'pki_public',
      'caddy_data',
      'pg_data',
      'minio_data',
      'secrets_core',
      'secrets_mailpit',
    ])
      expect(present.has(volume), volume).toBe(true);
    const seen = await volumes.inspect(MANIFEST_VOLUMES);
    expect(judgeManifest(outcome.state.files, seen)).toEqual({
      missing: [],
      contentChanged: [],
      permissionsWrong: [],
      unexpected: [],
    });
    expect(seen.files.get('secrets_core/jwt_es256_private_jwk')).toMatchObject({
      mode: '400',
      owner: '10010:10010',
    });
    expect(seen.files.get('secrets_valkey/valkey-auth.conf')).toMatchObject({
      mode: '400',
      owner: '999:1000',
    });
    expect(seen.files.get('secrets_migrate/pg_admin_password')?.hash).toBe(
      seen.files.get('secrets_pg/pg_admin_password')?.hash,
    );
    expect(seen.files.get('secrets_core/valkey_password')?.hash).toBe(
      seen.files.get('secrets_ops_api/valkey_password')?.hash,
    );
    expect(seen.files.get('pki_public/edge-ca.pem')).toMatchObject({ mode: '444', owner: '0:0' });
    expect(seen.directories.get('secrets_edge')).toMatchObject({ mode: '500', owner: '10013:10013' });
    // A1 M-8: no service volume holds a CA key; both authority keys live only in init_state
    const keys = [...seen.files.keys()].filter((path) => path.endsWith('-ca.key'));
    expect(keys.sort()).toEqual(['init_state/pki/edge-ca.key', 'init_state/pki/stack-ca.key']);
    expect(reportExpiry(seen, Date.now()).expired).toEqual([]);
    expect(
      [...seen.certificates.keys()].filter(
        (path) => !path.startsWith('init_state') && !path.startsWith('pki_public'),
      ),
    ).toHaveLength(8);
  });

  it('key material never reaches the terminal, the settings file or the disk of this computer', async () => {
    const values = await secretValues(project);
    expect(values.length).toBeGreaterThan(15);
    const settings = readFileSync(ctx.paths.settings, 'utf8');
    for (const value of values) {
      expect(said.join('\n')).not.toContain(value);
      expect(settings).not.toContain(value);
    }
    expect(settings).not.toMatch(/PRIVATE KEY|requirepass/);
  });

  it('control: a second run changes nothing and says so; the secrets are byte-identical', async () => {
    const before = await volumes.inspect(MANIFEST_VOLUMES);
    const second = context(project);
    const outcome = await runInit(second.ctx, {});
    expect(outcome.changed).toBe(false);
    expect(second.said.join('\n')).toContain('Nothing changed');
    const after = await volumes.inspect(MANIFEST_VOLUMES);
    expect(buildManifest(after)).toEqual(buildManifest(before));
    expect(buildManifest(after)).toEqual(outcome.state.files);
  });

  it('control: another mode (or domain) on an existing deployment is DEPLOYMENT_FACTS_MISMATCH and changes nothing', async () => {
    const before = buildManifest(await volumes.inspect(MANIFEST_VOLUMES));
    const error = await refused(
      runInit(context(project).ctx, { mode: 'live', domain: 'prometheusedu.com', edgeMode: 'acme' }),
    );
    expect(error.code).toBe('DEPLOYMENT_FACTS_MISMATCH');
    expect(buildManifest(await volumes.inspect(MANIFEST_VOLUMES))).toEqual(before);
  });

  it("control: a tampered file MODE is seen by `up`'s check and repaired by init, contents untouched", async () => {
    const state = await volumes.readState();
    if (state === undefined) throw new Error('no state');
    await tamper(
      project,
      ['secrets_core'],
      'chmod 0644 /vol/secrets_core/identity_email_pepper && chown 0:0 /vol/secrets_core/commerce_mrz_pepper',
    );
    const seen = await volumes.inspect(MANIFEST_VOLUMES);
    expect(() => assertFilesIntact(state, seen, Date.now(), () => undefined)).toThrow(
      /different owner or mode/,
    );
    const repair = context(project);
    const outcome = await runInit(repair.ctx, {});
    expect(outcome.changed).toBe(true);
    expect(repair.said.join('\n')).toContain('owners or modes put right: 2');
    const healed = await volumes.inspect(MANIFEST_VOLUMES);
    expect(() => assertFilesIntact(state, healed, Date.now(), () => undefined)).not.toThrow();
    expect(buildManifest(healed)).toEqual(state.files);
  });

  it('control: a changed secret, a missing secret volume and a lost init record are each INIT_STATE_INCONSISTENT and nothing is written', async () => {
    await tamper(
      project,
      ['secrets_core'],
      'chmod 0600 /vol/secrets_core/identity_ip_pepper && echo tampered > /vol/secrets_core/identity_ip_pepper && chmod 0400 /vol/secrets_core/identity_ip_pepper',
    );
    const changed = await refused(runInit(context(project).ctx, {}));
    expect(changed.code).toBe('INIT_STATE_INCONSISTENT');
    expect(changed.details).toEqual(['changed: secrets_core/identity_ip_pepper']);

    await volumes.remove(['secrets_edge']);
    const lost = await refused(runInit(context(project).ctx, {}));
    expect(lost.code).toBe('INIT_STATE_INCONSISTENT');
    expect(lost.details).toContain('volume secrets_edge');

    await volumes.remove(['init_state']);
    const noRecord = await refused(runInit(context(project).ctx, {}));
    expect(noRecord.code).toBe('INIT_STATE_INCONSISTENT');
    expect(noRecord.sentence).toContain('record of how they were made is missing');
  });
});

describe('[T8-P5c] init: an expired leaf is seen, refused by `up`, and renewed by init', () => {
  const project = 'prometheus-probe-p8b-in-expiry';
  it('control: leaves valid for one day are expired two days on -> CERT_EXPIRED for up (injected clock); init renews exactly the leaves, keeps the authorities and every secret', async () => {
    const first = context(project, { leafDays: 1 });
    const outcome = await runInit(first.ctx, {});
    const volumes = first.volumes;
    const twoDaysOn = Date.now() + 2 * 86_400_000;
    const seen = await volumes.inspect(MANIFEST_VOLUMES);
    expect(reportExpiry(seen, twoDaysOn).expired.length).toBe(8);
    expect(() => assertFilesIntact(outcome.state, seen, twoDaysOn, () => undefined)).toThrow(/expired/);
    const secretsBefore = Object.entries(buildManifest(seen)).filter(
      ([path, hash]) => hash !== null && path.startsWith('secrets_'),
    );

    const renew = context(project);
    const renewed = await runInit(renew.ctx, {});
    expect(renewed.changed).toBe(true);
    expect(renew.said.join('\n')).toContain('Certificates renewed: 8');
    const after = await volumes.inspect(MANIFEST_VOLUMES);
    expect(reportExpiry(after, Date.now()).expired).toEqual([]);
    expect(() => assertFilesIntact(renewed.state, after, Date.now(), () => undefined)).not.toThrow();
    expect(
      Object.entries(buildManifest(after)).filter(
        ([path, hash]) => hash !== null && path.startsWith('secrets_'),
      ),
    ).toEqual(secretsBefore);
    expect(after.files.get('init_state/pki/edge-ca.key')).toBeDefined();
    const again = await runInit(context(project).ctx, {});
    expect(again.changed).toBe(false);
  });
});

describe('[T8-P5c] init interrupted at each step resumes with the SAME generation and never mixes two', () => {
  const STEPS: readonly InitStep[] = [
    'state-volume',
    'intent',
    'settings',
    'volumes',
    'secrets',
    'pki',
    'complete',
  ];
  for (const step of STEPS) {
    it(`crash after "${step}": the next run resumes (or starts clean) and ends with one consistent, complete deployment`, async () => {
      const project = `prometheus-probe-p8b-in-int-${step.replace(/[^a-z]/g, '')}`;
      const { ctx, volumes } = context(project, {
        afterStep: (reached) => {
          if (reached === step) throw new Error(`simulated crash after ${step}`);
        },
      });
      await expect(runInit(ctx, {})).rejects.toThrow(/simulated crash/);
      const midway = await volumes.readState();
      const secretsMidway = Object.entries(buildManifest(await volumes.inspect(MANIFEST_VOLUMES))).filter(
        ([path, hash]) => hash !== null && path.startsWith('secrets_'),
      );

      const resumed = context(project);
      const outcome = await runInit(resumed.ctx, {});
      expect(outcome.state.status).toBe('complete');
      if (midway !== undefined) expect(outcome.state.generation).toBe(midway.generation);
      const seen = await volumes.inspect(MANIFEST_VOLUMES);
      expect(judgeManifest(outcome.state.files, seen)).toEqual({
        missing: [],
        contentChanged: [],
        permissionsWrong: [],
        unexpected: [],
      });
      // what the interrupted run had already written is still there, byte for byte
      const after = new Map(Object.entries(buildManifest(seen)));
      for (const [path, hash] of secretsMidway) expect(after.get(path), path).toBe(hash);
      expect((await runInit(context(project).ctx, {})).changed).toBe(false);
      await purge(project);
    });
  }
});
