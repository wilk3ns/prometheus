// T8 P6-1: additive init on REAL Docker (R1 S-1). Only objects named `prometheus-probe-p8b-*` are created (volumes, and the helper containers, which remove themselves); every project is removed by exact
// volume name at the end. The founder's project `prometheus-selfhost` is never named here.
//   pnpm test:selfhost            (needs Docker Desktop running)
// A deployment "made at f26a3ae" is made by today's init and then given the record exactly as f26a3ae wrote it (format 1, no volume set); the upgrade from the REAL f26a3ae code runs in the proof script
// `upgrade-proof.mjs`, not here (it needs that tree).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerCli } from '../cli/docker.js';
import { sweepStaleProbes } from './probe-sweep.js';
import { SelfhostError } from '../cli/errors.js';
import { runHelper } from '../cli/helper.js';
import { runInit, type InitContext, type InitStep } from '../cli/init.js';
import { LEGACY_V1_VOLUMES, type InitState } from '../cli/init-state.js';
import { LAYOUT, layoutOf, pathsFor, postgresImage, volumeName } from '../cli/layout.js';
import { planInit } from '../cli/init-plan.js';
import { buildManifest } from '../cli/manifest.js';
import { readSettings, writeSettings } from '../cli/settings.js';
import type { SettingsMigration } from '../cli/settings-migrations.js';
import { StackVolumes } from '../cli/volumes.js';
import { SERVICE_TABLE, type TableService } from '../service-table.mjs';

const docker = new DockerCli();
const work = mkdtempSync(join(tmpdir(), 'selfhost-additive-docker-'));
const created = new Set<string>();

/** One more service, with a data volume and a secret volume: what a later part adds. It has no compose definition: init and `up`'s additive routine do not need one. */
const PROBE_ROW: TableService = {
  service: 'probe',
  uid: 10098,
  gid: 10098,
  volumes: [
    { name: 'probe_data', kind: 'data', manifest: false, declared: true },
    { name: 'secrets_probe', kind: 'secret', manifest: true, declared: true },
  ],
  reads: [],
  networks: [],
  oneShot: false,
  rehearsalOnly: false,
};
/** The table of f26a3ae and 98e5510 (14 volumes): today's table without the row P6-3 added. Used only to show that a table which adds nothing changes nothing; P6-3's own upgrade is proved from the real 98e5510 code. */
const SINCE_LEGACY = [
  'minio-init',
  'clamd',
  'clamd-guard',
  'clamav-updater',
  'doc-sandbox',
  'curator-net',
  'curator',
];
const LEGACY = layoutOf(SERVICE_TABLE.filter((row) => !SINCE_LEGACY.includes(row.service)));
/** The volumes the later parts added (P6-3: minio-init's; P6-4: the signature cache and the sandbox's key), in the table's order. */
const LATER = ['secrets_minio_init', 'clamav_db', 'secrets_sandbox', 'secrets_curator'];
const GROWN = layoutOf([...SERVICE_TABLE, PROBE_ROW]);
/** What the upgrade adds: the volumes of the later parts and the two of the test's extra service. */
const ADDED = [...LATER, 'probe_data', 'secrets_probe'];

function context(project: string, extra: Partial<InitContext> = {}) {
  created.add(project);
  const said: string[] = [];
  const paths = pathsFor(project, work);
  return {
    ctx: { docker, project, paths, say: (line: string) => said.push(line), ...extra } satisfies InitContext,
    said,
    paths,
    volumes: new StackVolumes(docker, project, postgresImage()),
  };
}

// a killed earlier run leaves its volumes: sweep them (exact prefix) before this run makes its own
beforeAll(() => sweepStaleProbes('prometheus-probe-p8b-ad-'));

afterAll(async () => {
  for (const project of created) {
    const volumes = new StackVolumes(docker, project, postgresImage());
    const present = await volumes.existing();
    await volumes.remove(GROWN.every.filter((volume) => present.has(volume)));
  }
  rmSync(work, { recursive: true, force: true });
});

async function helper(
  project: string,
  mounts: readonly string[],
  script: string,
  writes: boolean,
): Promise<string> {
  const result = await runHelper(docker, {
    project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', script],
    mounts: mounts.map((volume) => ({ volume, readOnly: !writes })),
    writes,
  });
  if (result.code !== 0) throw new Error(`helper failed: ${result.stderr}`);
  return result.stdout;
}

/** Gives the deployment the record exactly as f26a3ae wrote it: format 1, no volume set, no settings version. */
async function asWrittenByF26a3ae(project: string): Promise<void> {
  const state = await new StackVolumes(docker, project, postgresImage()).readState();
  if (state === undefined) throw new Error('no state to rewrite');
  const { volumes: _volumes, settingsVersion: _version, ...rest } = state;
  // 14 volumes, as f26a3ae made them: today's init also made those of the later parts, which that deployment did not have
  await new StackVolumes(docker, project, postgresImage()).remove(LATER);
  const old = `${JSON.stringify({ ...rest, files: Object.fromEntries(Object.entries(rest.files).filter(([path]) => !LATER.some((volume) => path.startsWith(`${volume}/`)))), format: 1 }, null, 2)}\n`;
  const result = await runHelper(docker, {
    project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: [
      '-c',
      'umask 077 && cat > /vol/init_state/.tmp-init && chmod 0444 /vol/init_state/.tmp-init && mv -f /vol/init_state/.tmp-init /vol/init_state/init.json',
    ],
    mounts: [{ volume: 'init_state', readOnly: false }],
    input: old,
    writes: true,
  });
  if (result.code !== 0) throw new Error(result.stderr);
}

/** A fingerprint of every file of the manifest volumes: path, mode, owner, content hash prefix. Compared before and after; never prints content. */
async function snapshot(volumes: StackVolumes, layout = LAYOUT): Promise<Map<string, string>> {
  const seen = await volumes.inspect(layout.manifest);
  return new Map([...seen.files].map(([path, file]) => [path, `${file.mode} ${file.owner} ${file.hash}`]));
}

const recordText = (project: string): Promise<string> =>
  helper(project, ['init_state'], 'cat /vol/init_state/init.json', false);
const refused = async (run: Promise<unknown>): Promise<SelfhostError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};

/** The migration of the test: it changes a value init itself wrote, once. (The real DOCUMENT_CHECKING migration belongs to P6-4.) */
const FLIP: SettingsMigration = {
  version: 1,
  name: 'test: campaigns off',
  apply(settings) {
    if (settings.get('CAMPAIGNS_ENABLED') !== 'true') return [];
    settings.set('CAMPAIGNS_ENABLED', 'false');
    return ['CAMPAIGNS_ENABLED was true (what init wrote), it is now false.'];
  },
};

describe('[T8-P6-1 items 2, 3, 4] a deployment made at f26a3ae gains volumes and a settings migration, and keeps everything it had', () => {
  const project = 'prometheus-probe-p8b-ad-main';
  const { ctx, volumes, paths, said } = context(project);

  it('before anything: a deployment with nothing to add keeps its format-1 record byte for byte (a rollback can still read it), and init changes nothing', async () => {
    await runInit(ctx, {});
    await asWrittenByF26a3ae(project);
    const record = await recordText(project);
    expect(JSON.parse(record)).toMatchObject({ format: 1 });
    // what init WOULD do (the planner, nothing is written): with the table of f26a3ae nothing is to add; with today's table, the volumes of the later parts are, which is the upgrade proved below
    const state = await volumes.readState();
    const observe = async (layout: typeof LAYOUT) => ({
      volumes: await volumes.existing(),
      unlabelled: await volumes.unlabelled(layout.every),
      state,
      inspected: await volumes.inspect(layout.manifest),
    });
    const target = (layout: typeof LAYOUT) => ({ volumesFor: layout.volumesFor, settingsVersion: 0 });
    const legacy = planInit(await observe(LEGACY), {}, target(LEGACY));
    expect(legacy).toMatchObject({ kind: 'verify', additions: [], upgrade: false });
    const today = planInit(await observe(LAYOUT), {}, target(LAYOUT));
    expect(today).toMatchObject({ kind: 'verify', additions: LATER, upgrade: true });
    expect(await recordText(project)).toBe(record);
  });

  it('the upgrade: six volumes created and labelled, the secret one owned and sealed, every old file unchanged, the record is format 2 with 20 volumes, the setting migrated once', async () => {
    const before = await snapshot(volumes);
    const settingsBefore = readSettings(paths.settings);
    expect(settingsBefore?.get('CAMPAIGNS_ENABLED')).toBe('true');
    const upgraded = context(project, { layout: GROWN, migrations: [FLIP] });
    const outcome = await runInit(upgraded.ctx, {});
    expect(outcome.changed).toBe(true);
    expect(outcome.state).toMatchObject({ format: 2, status: 'complete', settingsVersion: 1 });
    expect(outcome.state.volumes).toHaveLength(20);
    expect(outcome.state.volumes).toEqual(expect.arrayContaining([...LEGACY_V1_VOLUMES.rehearsal, ...ADDED]));
    const present = await volumes.existing();
    for (const volume of ADDED) expect(present.has(volume), volume).toBe(true);
    expect(await helper(project, ['secrets_probe'], 'stat -c "%u:%g:%a" /vol/secrets_probe', false)).toBe(
      '10098:10098:500\n',
    );
    // labelled as compose labels its own, so a purge by label and `down` know them
    const labels = await docker.run([
      'volume',
      'inspect',
      volumeName(project, 'secrets_probe'),
      '--format',
      '{{index .Labels "com.docker.compose.project"}}',
    ]);
    expect(labels.stdout.trim()).toBe(project);

    const after = await snapshot(volumes);
    for (const [path, fingerprint] of before) expect(after.get(path), path).toBe(fingerprint);
    // the only new files are the five of P6-3's volume (the administrator's name and password, the three keys), the sandbox's public job key and the curator's copies
    expect([...after.keys()].filter((path) => !before.has(path)).sort()).toEqual(
      [
        'root_password',
        'root_user',
        's3_app_secret_access_key',
        's3_curator_secret_access_key',
        's3_ops_read_secret_access_key',
      ]
        .map((name) => `secrets_minio_init/${name}`)
        // the curator's volume (P6-6): copies of three values that exist
        .concat(
          ['s3_curator_secret_access_key', 'valkey_password', 'wiki_writer_db_password'].map(
            (name) => `secrets_curator/${name}`,
          ),
          'secrets_sandbox/job_public_jwk',
        )
        .sort(),
    );
    // the settings: migrated once, everything else as it was
    const settingsAfter = readSettings(paths.settings);
    expect(settingsAfter?.get('CAMPAIGNS_ENABLED')).toBe('false');
    for (const [key, value] of settingsBefore?.entries() ?? [])
      if (key !== 'CAMPAIGNS_ENABLED') expect(settingsAfter?.get(key), key).toBe(value);
    expect(said.join('\n') + upgraded.said.join('\n')).toContain(
      'Settings migration 1 (test: campaigns off)',
    );
    expect(upgraded.said.join('\n')).toContain(
      'adding 6 volumes (secrets_minio_init, clamav_db, secrets_sandbox, secrets_curator, probe_data, secrets_probe)',
    );
  });

  it('a second run changes nothing: not a file, not the record, not the settings', async () => {
    const record = await recordText(project);
    const before = await snapshot(volumes);
    const again = context(project, { layout: GROWN, migrations: [FLIP] });
    const outcome = await runInit(again.ctx, {});
    expect(outcome.changed).toBe(false);
    expect(await recordText(project)).toBe(record);
    expect(await snapshot(volumes)).toEqual(before);
    expect(again.said.join('\n')).toContain('Nothing changed');
  });

  it('control: a value the founder sets on purpose after the migration stays (the recorded version is past it); a deployment without the version would be flipped again', async () => {
    const settings = readSettings(paths.settings);
    if (settings === undefined) throw new Error('no settings');
    settings.set('CAMPAIGNS_ENABLED', 'true');
    writeSettings(paths.settings, settings);
    const outcome = await runInit(context(project, { layout: GROWN, migrations: [FLIP] }).ctx, {});
    expect(outcome.changed).toBe(false);
    expect(readSettings(paths.settings)?.get('CAMPAIGNS_ENABLED')).toBe('true');
    expect(outcome.state.settingsVersion).toBe(1);
  });
});

describe('[T8-P6-1 item 2] a recorded volume that is gone is a loss; the same volume not recorded is an addition', () => {
  const project = 'prometheus-probe-p8b-ad-loss';
  const { ctx, volumes } = context(project);

  it('delete a recorded volume: init and up refuse, name it, and create nothing', async () => {
    await runInit(ctx, {});
    await asWrittenByF26a3ae(project);
    await volumes.remove(['caddy_data']);
    const before = await volumes.existing();
    const error = await refused(runInit(context(project, { layout: GROWN }).ctx, {}));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.details).toEqual(['volume caddy_data']);
    expect(await volumes.existing()).toEqual(before);
    expect(JSON.parse(await recordText(project))).toMatchObject({ format: 1 });
  });

  it('control: take that volume out of the RECORDED set and the same run passes, creating it', async () => {
    const state = await volumes.readState();
    if (state === undefined) throw new Error('no state');
    const unrecorded: InitState = {
      ...state,
      format: 2,
      volumes: LEGACY_V1_VOLUMES.rehearsal.filter((v) => v !== 'caddy_data'),
      settingsVersion: 0,
    };
    const text = `${JSON.stringify(unrecorded, null, 2)}\n`;
    await runHelper(docker, {
      project,
      image: postgresImage(),
      entrypoint: 'sh',
      args: [
        '-c',
        'cat > /vol/init_state/.tmp-init && chmod 0444 /vol/init_state/.tmp-init && mv -f /vol/init_state/.tmp-init /vol/init_state/init.json',
      ],
      mounts: [{ volume: 'init_state', readOnly: false }],
      input: text,
      writes: true,
    });
    const outcome = await runInit(context(project).ctx, {});
    expect((await volumes.existing()).has('caddy_data')).toBe(true);
    expect(outcome.state.volumes).toContain('caddy_data');
    expect(outcome.state.status).toBe('complete');
  });
});

describe('[T8-P6-1 item 3] an addition made without its intent record is refused (skip the intent record: refused)', () => {
  const project = 'prometheus-probe-p8b-ad-nointent';
  const { ctx, volumes } = context(project);

  it('a volume of the table that exists, is labelled and is not recorded, while the record is complete, is of unknown origin', async () => {
    await runInit(ctx, {});
    await asWrittenByF26a3ae(project);
    await volumes.create('probe_data');
    const error = await refused(runInit(context(project, { layout: GROWN }).ctx, {}));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.details).toEqual(['volume probe_data']);
  });
});

describe('[T8-P6-1 item 3] an upgrade interrupted after each step is resumed: same generation, every old file unchanged, a complete record at the end', () => {
  const STEPS: readonly InitStep[] = [
    'upgrade-intent',
    'settings',
    'volumes',
    'secrets',
    'pki',
    'caddy',
    'complete',
  ];
  STEPS.forEach((step, index) => {
    // a project name of 40 or more name characters is, rightly, a secret-looking value to the compose rules (COMPOSE_PROJECT_NAME of migrate)
    it(`crash after "${step}"`, async () => {
      const project = `prometheus-probe-p8b-ad-crash-${String(index)}`;
      const { ctx, volumes } = context(project);
      await runInit(ctx, {});
      await asWrittenByF26a3ae(project);
      const before = await snapshot(volumes);
      const generation = (await volumes.readState())?.generation;

      const crashing = context(project, {
        layout: GROWN,
        migrations: [FLIP],
        afterStep: (reached) => {
          if (reached === step) throw new Error(`simulated crash after ${step}`);
        },
      });
      await expect(runInit(crashing.ctx, {})).rejects.toThrow(/simulated crash/);
      const midway = await volumes.readState();
      // the intent is on the volume from the first step on, with the OLD manifest and the OLD set; only the last step replaces it
      if (step === 'complete') expect(midway?.status).toBe('complete');
      else expect(midway).toMatchObject({ status: 'upgrading', format: 2, generation });
      if (step !== 'complete') expect(midway?.volumes).toHaveLength(14);
      expect(await volumes.readState().then((s) => s?.generation)).toBe(generation);

      const resumed = context(project, { layout: GROWN, migrations: [FLIP] });
      const outcome = await runInit(resumed.ctx, {});
      expect(outcome.state).toMatchObject({ status: 'complete', generation, settingsVersion: 1 });
      expect(outcome.state.volumes).toHaveLength(20);
      const after = await snapshot(volumes);
      for (const [path, fingerprint] of before) expect(after.get(path), path).toBe(fingerprint);
      expect(buildManifest(await volumes.inspect(GROWN.manifest))).toEqual(outcome.state.files);
      const again = await runInit(context(project, { layout: GROWN, migrations: [FLIP] }).ctx, {});
      expect(again.changed).toBe(false);
      const present = await volumes.existing();
      for (const volume of ADDED) expect(present.has(volume), volume).toBe(true);
    });
  });
});

describe('[T8-P6-1 item 6] a NEW edge authority is constrained for IP and e-mail names as well as DNS; an existing one is never replaced', () => {
  const project = 'prometheus-probe-p8b-ad-ca';
  const { ctx, volumes } = context(project);
  const SCRIPT = `
set -eu
cd /tmp
D=prometheusedu.localhost
leaf() { openssl ecparam -name prime256v1 -genkey -noout -out "$1.key"; openssl req -new -key "$1.key" -subj "/CN=$1" -out "$1.csr"
  printf 'subjectAltName=%s\\nextendedKeyUsage=serverAuth\\nbasicConstraints=CA:FALSE\\nkeyUsage=critical,digitalSignature\\n' "$2" > "$1.ext"
  openssl x509 -req -in "$1.csr" -CA "$3" -CAkey "$4" -set_serial "0x$(openssl rand -hex 8)" -days 10 -sha256 -extfile "$1.ext" -out "$1.pem" 2>/dev/null; }
verify() { if openssl verify -CAfile "$1" "$2.pem" >/dev/null 2>&1; then echo "$3 accepted"; else echo "$3 rejected"; fi; }
# the REAL edge authority, made by init
REAL=/vol/init_state/pki/edge-ca.pem; REALKEY=/vol/init_state/pki/edge-ca.key
# the CONTROL authority: the constraint of f26a3ae (DNS only)
openssl ecparam -name prime256v1 -genkey -noout -out old.key
openssl req -x509 -new -key old.key -sha256 -days 3650 -subj "/CN=old" -out old.pem -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -addext "nameConstraints=critical,permitted;DNS:$D"
for ca in real old; do
  if [ $ca = real ]; then CA=$REAL; KEY=$REALKEY; else CA=old.pem; KEY=old.key; fi
  leaf $ca-dns "DNS:$D,DNS:app.$D" $CA $KEY
  leaf $ca-outside "DNS:evil.example" $CA $KEY
  leaf $ca-ip "DNS:$D,IP:127.0.0.1" $CA $KEY
  leaf $ca-ip6 "DNS:$D,IP:::1" $CA $KEY
  leaf $ca-mail "DNS:$D,email:someone@evil.example" $CA $KEY
  for n in dns outside ip ip6 mail; do verify $CA $ca-$n "$ca $n"; done
done
openssl x509 -in $REAL -noout -ext nameConstraints | tr -s ' \\n' ' '
`;

  it('openssl rejects a certificate for an outside name, an IP (v4 and v6) and an outside e-mail under the new authority, accepts the domain; the DNS-only authority of f26a3ae accepts the IP and the e-mail', async () => {
    await runInit(ctx, {});
    const out = await helper(project, ['init_state'], SCRIPT, true);
    const lines = out.split('\n');
    for (const [name, verdict] of [
      ['real dns', 'accepted'],
      ['real outside', 'rejected'],
      ['real ip', 'rejected'],
      ['real ip6', 'rejected'],
      ['real mail', 'rejected'],
      // the control: without the new constraints the same certificates are accepted
      ['old dns', 'accepted'],
      ['old outside', 'rejected'],
      ['old ip', 'accepted'],
      ['old ip6', 'accepted'],
      ['old mail', 'accepted'],
    ] as const)
      expect(lines, name).toContain(`${name} ${verdict}`);
    expect(out).toMatch(
      /Permitted:.*DNS:prometheusedu\.localhost.*email:prometheusedu\.localhost.*Excluded:.*IP:0\.0\.0\.0\/0\.0\.0\.0/,
    );
  });

  it('the browser-facing leaf names exactly what the edge matrix serves (the list is passed in, not typed twice)', async () => {
    const { edgeServedNames } = await import('../cli/edge-names.js');
    const sans = await helper(
      project,
      ['secrets_edge'],
      'openssl x509 -in /vol/secrets_edge/edge_tls_cert.pem -noout -ext subjectAltName',
      false,
    );
    const names = [...sans.matchAll(/DNS:([a-z0-9.-]+)/g)].map((m) => m[1]).sort();
    expect(names).toEqual(edgeServedNames('prometheusedu.localhost').sort());
  });

  it('an existing authority is never replaced by a later init, with or without an upgrade', async () => {
    const before = await snapshot(volumes);
    expect(before.get('pki_public/edge-ca.pem')).toBeDefined();
    await asWrittenByF26a3ae(project);
    await runInit(context(project, { layout: GROWN }).ctx, {});
    const after = await snapshot(volumes);
    expect(after.get('pki_public/edge-ca.pem')).toBe(before.get('pki_public/edge-ca.pem'));
    expect(after.get('init_state/pki/edge-ca.pem')).toBe(before.get('init_state/pki/edge-ca.pem'));
    expect(after.get('init_state/pki/edge-ca.key')).toBe(before.get('init_state/pki/edge-ca.key'));
  });
});
