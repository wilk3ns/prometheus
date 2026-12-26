// T8 P6-1 (R1 S-1, S-6): the ONE service/volume table. The compose rules fail a rendered definition that has a service or a volume the table lacks, or the other way round; the layout, the owners, the
// manifest, the health judgement and the purge read the same table; the copies R1 named are gone and a test says so. Needs the `docker` CLI (no daemon) for the rendered definitions.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkRenderedCompose, SHARED_FACTS } from '../compose-rules.mjs';
import { PLACEHOLDER_IMAGES, renderCompose, type Rendered } from '../cli/compose.js';
import { DockerCli } from '../cli/docker.js';
import { edgeServedNames } from '../cli/edge-names.js';
import { judgeHealth } from '../cli/up.js';
import { LEGACY_V1_VOLUMES } from '../cli/init-state.js';
import { EVERY_VOLUME, LAYOUT, MANIFEST_VOLUMES, layoutOf, volumesFor } from '../cli/layout.js';
import { CADDY_OWNER, VOLUME_OWNERS } from '../cli/owners.js';
import { REHEARSAL_EXPLICIT_SETTINGS } from '../cli/settings.js';
import {
  SERVICE_TABLE,
  VOLUME_KINDS,
  composeServices,
  oneShotServices,
  volumeRows,
  type ServiceTable,
  type TableService,
} from '../service-table.mjs';

const read = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const docker = new DockerCli();

const REHEARSAL_VALUES = {
  SELFHOST_MODE: 'rehearsal',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
  EDGE_MODE: 'localhost',
  EDGE_HTTPS_PORT: '443',
  EDGE_HTTP_PORT: '80',
  PUBLIC_PORT_SUFFIX: '',
  MAILPIT_PORT: '8825',
  BREAKER_UAH_PER_EUR: '45',
  ...REHEARSAL_EXPLICIT_SETTINGS,
};
const LIVE_VALUES = {
  SELFHOST_MODE: 'live',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.com',
  EDGE_MODE: 'acme',
  EDGE_HTTPS_PORT: '443',
  EDGE_HTTP_PORT: '80',
  PUBLIC_PORT_SUFFIX: '',
  BREAKER_UAH_PER_EUR: '45',
};
const render = (mode: 'rehearsal' | 'live'): Promise<Rendered> => {
  const values = mode === 'rehearsal' ? REHEARSAL_VALUES : LIVE_VALUES;
  return renderCompose({
    docker,
    project: 'prometheus-probe-p61-unit',
    mode,
    variables: { ...PLACEHOLDER_IMAGES, ...values },
    settingsKeys: Object.keys(values),
  });
};

const codes = (config: Rendered, table?: ServiceTable, mode: 'rehearsal' | 'live' = 'rehearsal'): string[] =>
  [
    ...new Set(
      checkRenderedCompose(config, { mode, ...(table === undefined ? {} : { table }) }).map((v) => v.code),
    ),
  ].sort();

const without = (service: string): ServiceTable => SERVICE_TABLE.filter((row) => row.service !== service);
const withRow = (row: TableService): ServiceTable => [...SERVICE_TABLE, row];
const dropVolume = (volume: string): ServiceTable =>
  SERVICE_TABLE.map((row) => ({ ...row, volumes: row.volumes.filter((v) => v.name !== volume) }));
const GHOST: TableService = {
  service: 'ghost',
  uid: 10099,
  gid: 10099,
  volumes: [{ name: 'secrets_ghost', kind: 'secret', manifest: true, declared: true }],
  reads: [],
  networks: [],
  oneShot: false,
  rehearsalOnly: false,
};

describe('[T8-P6-1 item 1] the real definitions and the table describe the same stack, in both directions', () => {
  it('a rehearsal and a live definition each match the table exactly: no violation', async () => {
    expect(checkRenderedCompose(await render('rehearsal'), { mode: 'rehearsal' })).toEqual([]);
    expect(checkRenderedCompose(await render('live'), { mode: 'live' })).toEqual([]);
  });

  it('the table lists a service of the definition: the services of each mode are exactly the table rows of that mode', async () => {
    expect(Object.keys((await render('rehearsal'))['services'] as object).sort()).toEqual(
      composeServices('rehearsal').sort(),
    );
    expect(Object.keys((await render('live'))['services'] as object).sort()).toEqual(
      composeServices('live').sort(),
    );
  });

  it('control: a compose service with no row in the table is SERVICE_NOT_IN_TABLE (the same definition passes with its row)', async () => {
    const config = await render('rehearsal');
    expect(codes(config)).toEqual([]);
    expect(checkRenderedCompose(config, { mode: 'rehearsal', table: without('valkey') })).toContainEqual({
      code: 'SERVICE_NOT_IN_TABLE',
      service: 'valkey',
      detail: expect.stringContaining('no row'),
    });
  });

  it('control: a compose volume with no entry in the table is VOLUME_NOT_IN_TABLE', async () => {
    const config = await render('rehearsal');
    const found = checkRenderedCompose(config, { mode: 'rehearsal', table: dropVolume('pg_data') });
    expect(found.map((v) => v.code)).toContain('VOLUME_NOT_IN_TABLE');
    expect(found.find((v) => v.code === 'VOLUME_NOT_IN_TABLE')?.detail).toContain('pg_data');
  });

  it('control: a table service that the definition does not have is TABLE_SERVICE_NOT_IN_COMPOSE, and so is a volume it does not declare', async () => {
    const config = await render('rehearsal');
    const found = checkRenderedCompose(config, { mode: 'rehearsal', table: withRow(GHOST) });
    expect(found.map((v) => v.code).sort()).toEqual([
      'TABLE_SERVICE_NOT_IN_COMPOSE',
      'TABLE_VOLUME_NOT_IN_COMPOSE',
    ]);
  });

  it('control: a rehearsal-only service in a LIVE definition is refused, and is not missing from a live one', async () => {
    const rehearsal = await render('rehearsal');
    expect(codes(rehearsal, undefined, 'live')).toContain('SERVICE_NOT_IN_TABLE');
    expect(codes(await render('live'), undefined, 'live')).toEqual([]);
  });

  it("control: the table's uid is the compose `user:` (it replaces the regex test of owners): a different uid in the table is USER_NOT_IN_TABLE", async () => {
    const config = await render('rehearsal');
    const moved = SERVICE_TABLE.map((row) => (row.service === 'core' ? { ...row, uid: 10099 } : row));
    const found = checkRenderedCompose(config, { mode: 'rehearsal', table: moved });
    expect(found.map((v) => v.code)).toContain('USER_NOT_IN_TABLE');
    expect(found.find((v) => v.code === 'USER_NOT_IN_TABLE')?.service).toBe('core');
  });

  it('control: a service may mount only its own volumes and read-only what the table lets it read', async () => {
    const config = await render('rehearsal');
    const services = config['services'] as Record<string, { volumes?: unknown[] }>;
    const mutate = (service: string, extra: unknown): Rendered => ({
      ...config,
      services: {
        ...services,
        [service]: { ...services[service], volumes: [...(services[service]?.volumes ?? []), extra] },
      },
    });
    expect(codes(mutate('core', { type: 'volume', source: 'pg_data', target: '/x' }))).toEqual([
      'VOLUME_NOT_OWNED',
    ]);
    expect(
      codes(mutate('core', { type: 'volume', source: 'secrets_edge', target: '/y', read_only: true })),
    ).toEqual(['SECRET_NOT_NEEDED']);
    const writable = {
      ...config,
      services: {
        ...services,
        valkey: {
          ...services['valkey'],
          volumes: (services['valkey']?.volumes as { source?: string; read_only?: boolean }[]).map((v) =>
            v.source === 'pki_public' ? { ...v, read_only: false } : v,
          ),
        },
      },
    };
    expect(codes(writable as Rendered)).toEqual(['READ_VOLUME_WRITABLE']);
  });

  it("[T8-P6-3] minio-init's secrets are its own: no other service may mount them, and the MinIO server does not hold the user keys", async () => {
    const config = await render('rehearsal');
    const services = config['services'] as Record<string, { volumes?: unknown[] }>;
    const mounts = (name: string): string[] =>
      (services[name]?.volumes ?? []).map((v) => (v as { source?: string }).source ?? '');
    expect(mounts('minio-init').sort()).toEqual(['pki_public', 'secrets_minio_init']);
    for (const other of Object.keys(services).filter((name) => name !== 'minio-init'))
      expect(mounts(other), other).not.toContain('secrets_minio_init');
    expect(mounts('minio')).toContain('secrets_minio');
    const stolen = {
      ...config,
      services: {
        ...services,
        core: {
          ...services['core'],
          volumes: [
            ...(services['core']?.volumes ?? []),
            { type: 'volume', source: 'secrets_minio_init', target: '/z', read_only: true },
          ],
        },
      },
    };
    expect(codes(stolen as Rendered)).toEqual(['SECRET_NOT_NEEDED']);
  });
});

describe('[T8-P6-1 item 1] layout, owners, manifest, health and purge all read the table', () => {
  it('every row is well formed: a known kind, one owner per volume, no volume owned twice', () => {
    const names = volumeRows().map((v) => v.name);
    expect(new Set(names).size).toBe(names.length);
    for (const row of volumeRows()) expect(VOLUME_KINDS).toContain(row.kind);
    for (const row of SERVICE_TABLE) for (const read of row.reads) expect(names).toContain(read);
  });

  it('the layout of today is the fourteen volumes of f26a3ae (thirteen live) plus exactly what a later part added, and may only GROW: nothing of the frozen set is ever dropped from the table', () => {
    // P6-3 added secrets_minio_init (the object-store setup step's own secrets), P6-4 secrets_sandbox and clamav_db, P6-6 secrets_curator; the next part that adds a volume adds it HERE, in the same commit
    const ADDED_SINCE = ['secrets_minio_init', 'secrets_sandbox', 'clamav_db', 'secrets_curator'];
    expect([...volumesFor('rehearsal')].sort()).toEqual(
      [...LEGACY_V1_VOLUMES.rehearsal, ...ADDED_SINCE].sort(),
    );
    expect([...volumesFor('live')].sort()).toEqual([...LEGACY_V1_VOLUMES.live, ...ADDED_SINCE].sort());
    expect(LEGACY_V1_VOLUMES.rehearsal).toHaveLength(14);
    for (const mode of ['rehearsal', 'live'] as const)
      for (const volume of LEGACY_V1_VOLUMES[mode]) expect(volumesFor(mode)).toContain(volume);
  });

  it('control: another table gives another layout (the layout is a function of the table, not a list)', () => {
    const grown = layoutOf(withRow(GHOST));
    expect(grown.volumesFor('rehearsal')).toContain('secrets_ghost');
    expect(grown.owners['secrets_ghost']).toEqual({ uid: 10099, gid: 10099 });
    expect(grown.every).toContain('secrets_ghost');
    expect(grown.manifest).toContain('secrets_ghost');
    expect(LAYOUT.every).not.toContain('secrets_ghost');
    expect(layoutOf(dropVolume('secrets_edge')).owners).not.toHaveProperty('secrets_edge');
  });

  it('owners, the manifest volumes and the purge set are the table: a secret volume has its service uid, Caddy writes as the edge', () => {
    expect(VOLUME_OWNERS['secrets_valkey']).toEqual({ uid: 999, gid: 1000 });
    expect(VOLUME_OWNERS['secrets_core']).toEqual({ uid: 10010, gid: 10010 });
    expect(Object.keys(VOLUME_OWNERS).sort()).toEqual(LAYOUT.ofKind('secret').slice().sort());
    expect(CADDY_OWNER).toEqual({ uid: 10013, gid: 10013 });
    expect(MANIFEST_VOLUMES.slice(0, 2)).toEqual(['init_state', 'pki_public']);
    expect([...EVERY_VOLUME].sort()).toEqual(
      [
        ...LEGACY_V1_VOLUMES.rehearsal,
        'secrets_minio_init',
        'secrets_sandbox',
        'clamav_db',
        'secrets_curator',
      ].sort(),
    );
    expect(EVERY_VOLUME).not.toContain('valkey_data');
  });

  it('health: the one-shot services are the table’s (migrate must exit 0, a new one-shot is judged the same way, a long-running one is not)', () => {
    expect(oneShotServices()).toEqual(['minio-init', 'migrate']);
    const rows = [
      { Service: 'migrate', State: 'exited', ExitCode: 0 },
      { Service: 'core', State: 'running', Health: 'healthy' },
    ];
    expect(judgeHealth(rows, ['migrate', 'core']).problems).toEqual([]);
    expect(judgeHealth([{ ...rows[0], ExitCode: 1 }, rows[1]!], ['migrate', 'core']).problems[0]).toContain(
      'migrate: exited, exit code 1',
    );
    // T8 P6-3: the object-store setup step is judged the same way: it must have exited with 0
    const withInit = [{ Service: 'minio-init', State: 'exited', ExitCode: 0 }, ...rows];
    expect(judgeHealth(withInit, ['minio-init', 'migrate', 'core']).problems).toEqual([]);
    expect(
      judgeHealth([{ ...withInit[0], ExitCode: 1 }, ...rows], ['minio-init', 'migrate', 'core']).problems,
    ).toEqual(['minio-init: exited, exit code 1 (it must finish with 0)']);
    expect(judgeHealth(rows, ['minio-init', 'migrate', 'core']).problems).toEqual([
      'minio-init: not started',
    ]);
    // control: the same rows are judged as one-shot or not by the TABLE'S list, not by a name in the code
    expect(judgeHealth(rows, ['migrate', 'core'], []).problems).toEqual(['migrate: exited']);
    expect(judgeHealth(rows, ['migrate', 'core'], ['migrate', 'core']).problems).toEqual([
      'core: running, exit code undefined (it must finish with 0)',
    ]);
  });
});

/** The text of the copies R1 S-6 named. Each finder returns what it found; a planted copy is found (the control), the real sources have none. */
const findCopies = {
  staleValkeyVolume: (text: string): boolean => /valkey_data/.test(text),
  edgeModeUnion: (text: string): boolean => /'localhost'\s*\|\s*'acme'\s*\|\s*'cloudflare'/.test(text),
  edgeHostLiteral: (text: string): boolean => /(app|pay|ops|hooks|blob|www)\.\$DOMAIN/.test(text),
  missingTestCitation: (text: string): boolean => /owners\.test\.ts/.test(text),
};

describe('[T8-P6-1 S-6] the duplicates R1 named are gone', () => {
  it.each([
    [
      'the stale valkey_data volume',
      'staleValkeyVolume',
      ['cli/layout.ts', 'cli/owners.ts', 'cli/init.ts', 'cli/down.ts', 'service-table.mjs'],
      "const V = ['valkey_data']",
    ],
    [
      'the EdgeMode union',
      'edgeModeUnion',
      ['cli/init-state.ts', 'cli/settings.ts', 'cli/init-plan.ts'],
      "type EdgeMode = 'localhost' | 'acme' | 'cloudflare';",
    ],
    [
      'the edge host names in the certificate script',
      'edgeHostLiteral',
      ['cli/container/issue-pki.sh'],
      'leaf edge-ca x "$DOMAIN,app.$DOMAIN"',
    ],
    [
      'the citation of a test that does not exist',
      'missingTestCitation',
      ['cli/owners.ts'],
      '(`owners.test.ts`)',
    ],
  ] as const)('%s', (_label, finder, files, planted) => {
    expect(findCopies[finder](planted), 'control: a planted copy is found').toBe(true);
    for (const file of files) expect(findCopies[finder](read(file)), file).toBe(false);
  });

  it("the edge's leaf names are the matrix's: the CLI passes them in, the script has no list", () => {
    expect(edgeServedNames('prometheusedu.localhost')).toEqual([
      'prometheusedu.localhost',
      'pay.prometheusedu.localhost',
      'app.prometheusedu.localhost',
      'ops.prometheusedu.localhost',
      'hooks.prometheusedu.localhost',
      'blob.prometheusedu.localhost',
      'www.prometheusedu.localhost',
    ]);
    expect(read('cli/container/issue-pki.sh')).toContain('"$EDGE_NAMES"');
  });

  it('SHARED_FACTS cannot be derived at render time (Compose drops the x- blocks), so it is pinned to them: it is exactly the keys of the mode facts and the vendor toggles', () => {
    const keysOf = (file: string, anchor: string): string[] => {
      const block = new RegExp(`^${anchor}: &[a-z-]+\\n((?: {2}[A-Z_]+:.*\\n)+)`, 'm').exec(read(file));
      if (block?.[1] === undefined) throw new Error(`${anchor} not found in ${file}`);
      return [...block[1].matchAll(/^ {2}([A-Z_]+):/gm)].map((m) => m[1] ?? '');
    };
    const fromCompose = [
      ...keysOf('compose.yaml', 'x-mode-facts'),
      ...keysOf('compose.yaml', 'x-vendor-toggles'),
    ].sort();
    expect([...SHARED_FACTS].sort()).toEqual(fromCompose);
    // control: a list with one fact missing, or one more, is not the compose blocks
    expect(SHARED_FACTS.slice(1).sort()).not.toEqual(fromCompose);
    expect([...SHARED_FACTS, 'EXTRA'].sort()).not.toEqual(fromCompose);
  });
});

describe('[ENG-T8 ADR-06/07, P6-4] the document pipeline in the table', () => {
  const row = (name: string) => SERVICE_TABLE.find((r) => r.service === name)!;
  const sharing = (name: string): string[] =>
    SERVICE_TABLE.filter(
      (r) => r.service !== name && r.networks.some((n) => row(name).networks.includes(n)),
    ).map((r) => r.service);

  it('the signature updater shares no network with any service; clamd is reachable by the guard only', () => {
    expect(sharing('clamav-updater')).toEqual([]);
    expect(sharing('clamd')).toEqual(['clamd-guard']);
    // CONTROL: the sandbox does share one (with the guard and the core)
    expect(sharing('doc-sandbox')).toContain('clamd-guard');
  });

  it('clamd only reads the database the updater writes; the database is a cache, not data to keep', () => {
    expect(row('clamd').reads).toContain('clamav_db');
    expect(row('clamd').volumes).toEqual([]);
    expect(volumeRows().find((v) => v.name === 'clamav_db')?.kind).toBe('cache');
  });
});
