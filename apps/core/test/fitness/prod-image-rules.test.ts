import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CODES,
  DEV_PASSWORD_EXEMPTION,
  IMAGE_ALLOWLIST,
  MAX_SCANNED_BYTES,
  RULES,
  RULE_IDS,
  addLayerEntry,
  checkCaddyBinary,
  checkConfig,
  checkContent,
  checkLayerResidue,
  type ImageEntry,
  checkOneShots,
  checkPath,
  checkSize,
  checkWebBuildPair,
  needsContent,
  newLayerSummary,
} from '../../../../scripts/prod-image-rules.mjs';
import { sharedLayerCount } from '../../../../scripts/image-layers.mjs';
import { readTar } from '../../../../scripts/tar-stream.mjs';

/**
 * [ADR-S-T8-03][ENG-T8 1.2] The rules of `prod-image-check`, on hand-made entries. Each code has a rule that raises it AND a clean twin that must not (the failing control of the CLI itself, the bad
 * image, is `pnpm prod-image-check:control`). The dev-password exemption is exact: path AND hash AND role.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PINNED = 'sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5';
const goodConfig = {
  User: '10010:10010',
  Env: ['NODE_ENV=production', 'SECRETS_DIR=/run/prometheus/secrets', 'DB_PASSWORD_FILE=/run/x'],
  Labels: { 'org.opencontainers.image.base.digest': PINNED },
};
const contentViolations = (path: string, text: string, role = 'core') =>
  checkContent({
    role,
    path,
    sha256: createHash('sha256').update(text).digest('hex'),
    content: Buffer.from(text),
  });
const content = (path: string, text: string, role = 'core') =>
  contentViolations(path, text, role).map((v) => v.code);
/** assembled from two pieces so the test source never holds a key header as one token */
const PRIVATE_KEY_HEADER = ['-----BEGIN PRIVATE ', 'KEY-----'].join('');
/** The literals the P6-2 rows look for, assembled at run time so that no scanner finds one in this repository (every value is invented). */
const SK_LIVE = ['sk_', 'live_INERTTESTVALUE0123'].join('');
const RK_LIVE = ['rk_', 'live_INERTTESTVALUE0123'].join('');
const WHSEC = ['whsec', '_INERTTESTVALUE0123'].join('');
const MEMBER = 'INERTTESTMEMBER0123456789abcdef';
const jwk = (members: Record<string, string>): string => JSON.stringify(members);

type LayerEntry = { path: string; type?: string; text?: string };
/** Layers from hand-made tar entries: `text` are the bytes of a file (every path used here is a first-party one the content rows read). */
function layersOf(...layers: LayerEntry[][]) {
  return layers.map((entries) => {
    const summary = newLayerSummary();
    for (const e of entries) {
      const content = e.text === undefined ? undefined : Buffer.from(e.text);
      addLayerEntry(summary, {
        role: 'core',
        path: e.path,
        type: e.type ?? '0',
        size: content?.length ?? 0,
        content,
      });
    }
    return summary;
  });
}
const KEY_PATH = 'app/dist-prod/residue-key.json';
const residueLayers = () =>
  layersOf(
    [{ path: KEY_PATH, text: `${PRIVATE_KEY_HEADER}\nINERT\n` }],
    [{ path: `app/dist-prod/.wh.residue-key.json` }],
  );

describe('[ADR-S-T8-03] prod-image rules', () => {
  it("every RULE has a hand-made case that raises it (a rule nothing can raise is a defect), and every code is some rule's", () => {
    const base = { layers: ['l1', 'l2'], entrypoint: ['docker-entrypoint.sh'], env: ['PATH=/bin'] };
    const entry = { cmd: 'dist-prod/server-prod.js', env: {} };
    const raised = new Set<string>([
      ...checkConfig({
        config: {
          User: '',
          Env: ['API_KEY=x', 'FOO=sk_live_INERTCONTROL', 'MODE=rehearsal', 'NODE_ENV=development'],
          Labels: { 'x.api_key': 'y' },
          Entrypoint: null,
          Cmd: ['other'],
        },
        pinnedBase: PINNED,
        entry,
        base,
        layers: ['other'],
      }).map((v) => v.rule),
      ...checkConfig({
        config: { ...goodConfig, Labels: {} },
        pinnedBase: PINNED,
        role: 'edge',
        pinnedCaddy: 'sha256:c',
      }).map((v) => v.rule),
      ...checkCaddyBinary({ actual: 'a', expected: 'b' }).map((v) => v.rule),
      ...[
        'app/node_modules/@prometheus/infra-adapters/dist/local/x.js',
        'app/node_modules/@prometheus/infra-adapters/dist/fakes/x.js',
        'app/node_modules/@prometheus/config/dist/dev-core.js',
        'app/dist-prod/composition/dev.js',
        'app/dist-prod/dev-routes.js',
        'app/dist-prod/mock-oidc.js',
        'app/a.js.map',
        'app/packages/runtime-config/dev/x.js',
        'app/cassettes/a.json',
        'app/dist-prod/a.cassette.json',
        'app/dist-prod/server.pem',
        'app/.env.production',
      ].flatMap((p) => checkPath(p).map((v) => v.rule)),
      ...checkPath('app/web/client/index.html', 'web-ssr').map((v) => v.rule),
      ...checkSize({ path: 'app/dist-prod/big.js', size: MAX_SCANNED_BYTES + 1 }).map((v) => v.rule),
      ...checkWebBuildPair({
        edge: { label: 'a', id: 'x' },
        ssr: { label: 'b', id: 'y' },
      }).map((v) => v.rule),
      ...checkConfig({ config: { ...goodConfig, Labels: {} }, pinnedBase: PINNED, role: 'web-ssr' }).map(
        (v) => v.rule,
      ),
      ...contentViolations(
        'app/dist-prod/a.js',
        "'/api/v1/dev/x' dev_app_core stripe-fake x-test- turnstile-fake MOCK_OIDC",
      ).map((v) => v.rule),
      ...checkContent({
        role: 'core',
        path: 'app/dist-prod/a.js',
        sha256: 'x',
        content: Buffer.from('//# sourceMappingURL=a.js.map\n' + PRIVATE_KEY_HEADER),
      }).map((v) => v.rule),
      ...checkContent({
        role: 'core',
        path: 'app/node_modules/@prometheus/config/package.json',
        sha256: 'x',
        content: Buffer.from('{"exports":{"./dev":"./x.js"}}'),
      }).map((v) => v.rule),
      ...contentViolations(
        'app/dist-prod/a.json',
        `${jwk({ kty: 'EC', crv: 'P-256', d: MEMBER })} ${SK_LIVE} ${WHSEC}`,
      ).map((v) => v.rule),
      ...checkLayerResidue({ layers: residueLayers() }).map((v) => v.rule),
      ...checkOneShots({ entry: { ...entry, oneShots: ['dist-prod/prod-ticket-counts.js'] }, paths: [] }).map(
        (v) => v.rule,
      ),
    ]);
    expect([...raised].sort()).toEqual([...RULE_IDS].sort());
    expect(new Set(RULES.map((r) => r.code))).toEqual(new Set(CODES));
  });

  it('the failing control plants one file per RULE: every rule id appears as a marker in bad.Dockerfile, and no marker names a rule that does not exist', () => {
    const text = readFileSync(join(REPO, 'deploy/images/test/bad.Dockerfile'), 'utf8');
    const markers = new Set([...text.matchAll(/RULE ([a-z][a-z-]*)/g)].map((m) => m[1] ?? ''));
    expect([...markers].sort()).toEqual([...RULE_IDS].sort());
  });

  it('paths: local adapters, dev composition, dev routes, mock-oidc, maps, cassettes and runtime-config/dev are refused; the production tree is clean', () => {
    for (const bad of [
      'app/node_modules/.pnpm/x/node_modules/@prometheus/infra-adapters/dist/local/index.js',
      'app/dist-prod/composition/dev.js',
      'app/dist-prod/composition/dev-routes.js',
      'app/dist-prod/mock-oidc.js',
      'app/dist-prod/a.js.map',
      'app/node_modules/@prometheus/runtime-config/dev/index.js',
      'app/src/cassettes/x.json',
      'app/node_modules/.pnpm/x/node_modules/@prometheus/config/dist/dev-core.js',
      'app/node_modules/@prometheus/config/dist/dev-core.d.ts',
    ])
      expect(checkPath(bad).length, bad).toBeGreaterThan(0);
    // the dev-core path rule alone (no MOCK_OIDC bytes needed): reported as IMAGE_LOCAL_FAKE, and, because config's allow-list does not name it, as an unlisted entry too
    expect(checkPath('app/node_modules/@prometheus/config/dist/dev-core.js').map((v) => v.rule)).toEqual([
      'dev-core-loader',
      'package-entry-unlisted',
    ]);
    for (const good of [
      'app/dist-prod/server-prod.js',
      'app/dist-prod/composition/prod.js',
      'app/node_modules/@prometheus/infra-adapters/dist/caddy/edge.js',
      'app/node_modules/@prometheus/infra-adapters/dist/valkey/valkey-cache.js',
    ])
      expect(checkPath(good), good).toEqual([]);
  });

  it('content: dev route bytes, dev passwords, test hooks and source map comments in first-party js; third-party packages are not content-scanned', () => {
    expect(content('app/dist-prod/a.js', "route('/api/v1/dev/match')")).toEqual(['IMAGE_DEV_ROUTE']);
    expect(content('app/dist-prod/a.js', "pw('dev_wiki_writer')")).toEqual(['IMAGE_DEV_PASSWORD']);
    expect(content('app/dist-prod/a.js', "h('x-test-ip')")).toEqual(['IMAGE_TEST_HOOK']);
    expect(content('app/dist-prod/a.js', 'x\n//# sourceMappingURL=a.js.map')).toEqual(['IMAGE_SOURCE_MAP']);
    expect(content('app/dist-prod/a.js', "const ok = 'production';")).toEqual([]);
    expect(
      content('app/node_modules/.pnpm/x/node_modules/left-pad/index.js', "'/api/v1/dev/' dev_dependencies"),
    ).toEqual([]);
    expect(needsContent('app/node_modules/.pnpm/x/node_modules/left-pad/index.js')).toBe(false);
    expect(needsContent('app/node_modules/@prometheus/config/dist/core.js')).toBe(true);
    expect(needsContent('usr/lib/x.js')).toBe(false);
  });

  it('the dev-password exemption is exact: the migrate image, the 0001 path, and its SHA-256 (a changed file, another path or another role is refused)', () => {
    const real = readFileSync(join(REPO, 'db/migrations/202611260001_t1_roles_and_crawler.sql'));
    const sha256 = createHash('sha256').update(real).digest('hex');
    expect(sha256).toBe(DEV_PASSWORD_EXEMPTION.sha256);
    const run = (role: string, path: string, body: Buffer, hash: string) =>
      checkContent({ role, path, sha256: hash, content: body }).map((v) => v.code);
    const path = 'app/db/migrations/202611260001_t1_roles_and_crawler.sql';
    expect(run('migrate', path, real, sha256)).toEqual([]);
    expect(run('core', path, real, sha256)).toEqual(['IMAGE_DEV_PASSWORD']);
    expect(run('migrate', 'app/db/migrations/202611260002_other.sql', real, sha256)).toEqual([
      'IMAGE_DEV_PASSWORD',
    ]);
    const edited = Buffer.concat([real, Buffer.from("\nALTER ROLE app_core PASSWORD 'dev_app_core';\n")]);
    expect(run('migrate', path, edited, createHash('sha256').update(edited).digest('hex'))).toEqual([
      'IMAGE_DEV_PASSWORD',
    ]);
  });

  it('config: root or no user, an unpinned or missing base digest and secret-like env or labels are refused; pointer variables (_FILE) are not secrets', () => {
    const codes = (c: object) => checkConfig({ config: c, pinnedBase: PINNED }).map((v) => v.code);
    expect(codes(goodConfig)).toEqual([]);
    expect(codes({ ...goodConfig, User: '' })).toEqual(['IMAGE_ROOT_USER']);
    expect(codes({ ...goodConfig, User: '0' })).toEqual(['IMAGE_ROOT_USER']);
    expect(codes({ ...goodConfig, User: 'root:root' })).toEqual(['IMAGE_ROOT_USER']);
    expect(codes({ ...goodConfig, User: '10010' })).toEqual([]);
    expect(codes({ ...goodConfig, Labels: {} })).toEqual(['IMAGE_UNPINNED']);
    expect(codes({ ...goodConfig, Labels: null })).toEqual(['IMAGE_UNPINNED']);
    expect(codes({ ...goodConfig, Env: ['STRIPE_SECRET_KEY=x'] })).toEqual(['IMAGE_SECRET_ENV']);
    expect(codes({ ...goodConfig, Env: ['AUTH_TOKEN=x'] })).toEqual(['IMAGE_SECRET_ENV']);
  });
});

describe('[ADR-S-T8-03] tar reader', () => {
  const block = (name: string, body: string, type = '0'): Buffer => {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write(body.length.toString(8).padStart(11, '0'), 124, 12);
    header.write(type, 156, 1);
    const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
    padded.write(body);
    return Buffer.concat([header, padded]);
  };
  function* pieces(buf: Buffer, size: number): Generator<Buffer> {
    for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
  }
  const chunks = (buf: Buffer, size: number): AsyncIterable<Buffer> => Readable.from(pieces(buf, size));

  it('yields files across arbitrary chunk boundaries, GNU long names and only the contents asked for', async () => {
    const long = `app/${'d'.repeat(120)}/file.js`;
    const tar = Buffer.concat([
      block('app/a.js', 'alpha'),
      block('app/dir/', '', '5'),
      block('././@LongLink', `${long}\0`, 'L'),
      block('truncated-name', 'beta'),
      Buffer.alloc(1024),
    ]);
    const seen: Array<{ path: string; text: string | undefined }> = [];
    for await (const e of readTar(chunks(tar, 333), (path) => path.endsWith('.js')))
      seen.push({ path: e.path, text: e.content?.toString() });
    expect(seen).toEqual([
      { path: 'app/a.js', text: 'alpha' },
      { path: 'app/dir/', text: undefined },
      { path: long, text: 'beta' },
    ]);
  });
});

describe('[T8-P6-2] tar entry offsets', () => {
  it('every entry says where its data starts, so a member of an archive can be read by range', async () => {
    const header = (name: string, body: string): Buffer => {
      const h = Buffer.alloc(512);
      h.write(name, 0, 100);
      h.write(body.length.toString(8).padStart(11, '0'), 124, 12);
      h.write('0', 156, 1);
      return h;
    };
    const padded = (body: string): Buffer => {
      const b = Buffer.alloc(Math.ceil(body.length / 512) * 512);
      b.write(body);
      return b;
    };
    const tar = Buffer.concat([
      header('one', 'alpha'),
      padded('alpha'),
      header('two', 'b'.repeat(700)),
      padded('b'.repeat(700)),
      Buffer.alloc(1024),
    ]);
    const seen: Array<{ path: string; text: string }> = [];
    for await (const e of readTar(Readable.from([tar.subarray(0, 600), tar.subarray(600)]), () => false))
      seen.push({ path: e.path, text: tar.subarray(e.offset, e.offset + e.size).toString() });
    expect(seen).toEqual([
      { path: 'one', text: 'alpha' },
      { path: 'two', text: 'b'.repeat(700) },
    ]);
  });
});

describe('[ADR-S-T8-03, T8 P5b-3] the edge image', () => {
  const CADDY = 'sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0';
  const edgeConfig = {
    ...goodConfig,
    User: '10013:10013',
    Labels: {
      ...goodConfig.Labels,
      'com.prometheus.edge.caddy.digest': CADDY,
      'com.prometheus.web-build': 'build-1',
    },
  };
  const codes = (config: object, role = 'edge') =>
    checkConfig({ config, pinnedBase: PINNED, role, pinnedCaddy: CADDY }).map((v) => `${v.code} ${v.path}`);

  it('the edge role pins the Caddy digest too: a missing or different label is refused, other roles do not need it', () => {
    expect(codes(edgeConfig)).toEqual([]);
    expect(
      codes({ ...goodConfig, Labels: { ...goodConfig.Labels, 'com.prometheus.web-build': 'build-1' } }),
    ).toEqual(['IMAGE_UNPINNED Config.Labels.com.prometheus.edge.caddy.digest']);
    expect(
      codes({
        ...edgeConfig,
        Labels: { ...edgeConfig.Labels, 'com.prometheus.edge.caddy.digest': 'sha256:0' },
      }),
    ).toHaveLength(1);
    expect(codes(goodConfig, 'core')).toEqual([]);
  });

  it('the built web origins under srv/dist are first-party: dev routes and test hooks in them are refused, a clean bundle is not, and a vendor library name is not a hook', () => {
    expect(content('srv/dist/public/a.js', "fetch('/api/v1/dev/reset')")).toEqual(['IMAGE_DEV_ROUTE']);
    expect(content('srv/dist/app/assets/a.js', "h('x-test-user')")).toEqual(['IMAGE_TEST_HOOK']);
    expect(content('srv/dist/ops/index.html', "<script>fetch('/api/v1/dev/x')</script>")).toEqual([
      'IMAGE_DEV_ROUTE',
    ]);
    expect(content('srv/dist/app/assets/a.js', "export const ok = 'x';")).toEqual([]);
    expect(needsContent('srv/dist/app/assets/a.js')).toBe(true);
    expect(needsContent('srv/other/a.js')).toBe(false);
  });
});

describe('[ADR-S-T8-03, T8 P5b-4a] the web-ssr image and the web-build identity', () => {
  const ssrConfig = {
    ...goodConfig,
    User: '10015:10015',
    Labels: { ...goodConfig.Labels, 'com.prometheus.web-build': 'build-1' },
  };
  const config = (c: object, role: string) =>
    checkConfig({ config: c, pinnedBase: PINNED, role }).map((v) => `${v.code} ${v.path}`);

  it('IMAGE_SSR_CLIENT_FILES: prerendered HTML or a client tree in the web-ssr image is refused; the server bundle, node_modules and other roles are not', () => {
    for (const path of [
      'app/web/client/index.html',
      'app/web/client/_astro/Base.css',
      'app/web/server/pages/az/index.html',
      'app/dist/client/robots.txt',
    ])
      expect(
        checkPath(path, 'web-ssr').map((v) => v.code),
        path,
      ).toEqual(['IMAGE_SSR_CLIENT_FILES']);
    for (const path of [
      'app/web/server/entry.mjs',
      'app/web/server/chunks/WikiLayout_x.mjs',
      'app/dist/main.js',
      'app/node_modules/.pnpm/preact@11.3.0/node_modules/preact/README.html',
      'app/node_modules/some-client/index.js',
    ])
      expect(checkPath(path, 'web-ssr'), path).toEqual([]);
    // the same HTML is the edge's business: only the web-ssr role refuses it
    expect(checkPath('srv/dist/public/az/index.html', 'edge')).toEqual([]);
    expect(checkPath('app/web/client/index.html', 'core')).toEqual([]);
  });

  it('IMAGE_WEB_BUILD_MISMATCH (config): the edge and web-ssr roles need the web-build label, other roles do not', () => {
    expect(config(ssrConfig, 'web-ssr')).toEqual([]);
    expect(config(goodConfig, 'web-ssr')).toEqual([
      'IMAGE_WEB_BUILD_MISMATCH Config.Labels.com.prometheus.web-build',
    ]);
    expect(
      config({ ...ssrConfig, Labels: { ...ssrConfig.Labels, 'com.prometheus.web-build': '' } }, 'web-ssr'),
    ).toEqual(['IMAGE_WEB_BUILD_MISMATCH Config.Labels.com.prometheus.web-build']);
    expect(config(goodConfig, 'core')).toEqual([]);
  });

  it('IMAGE_WEB_BUILD_MISMATCH (pair): equal label and content id pass; a different label, a different id, or a missing one is refused', () => {
    const a = { label: 'build-1', id: 'abc' };
    expect(checkWebBuildPair({ edge: a, ssr: { ...a } })).toEqual([]);
    expect(checkWebBuildPair({ edge: a, ssr: { ...a, label: 'build-2' } }).map((v) => v.path)).toEqual([
      'Config.Labels.com.prometheus.web-build',
    ]);
    expect(checkWebBuildPair({ edge: a, ssr: { ...a, id: 'def' } }).map((v) => v.path)).toEqual([
      'app/web-build.id',
    ]);
    expect(checkWebBuildPair({ edge: a, ssr: { label: undefined, id: undefined } })).toHaveLength(2);
    expect(checkWebBuildPair({ edge: { label: '', id: '' }, ssr: a })).toHaveLength(2);
  });

  it('the content id file is read for the pair check; the web-build label is no secret-like label', () => {
    expect(needsContent('app/web-build.id')).toBe(true);
    expect(config(ssrConfig, 'web-ssr')).toEqual([]);
  });
});

describe('[R1 early read M-10] what the check no longer takes on trust', () => {
  const BASE = {
    layers: ['sha256:l1', 'sha256:l2'],
    entrypoint: ['docker-entrypoint.sh'],
    env: ['PATH=/usr/local/bin:/bin', 'NODE_VERSION=24.22.3', 'YARN_VERSION=1.22.22'],
  };
  const ENTRY = {
    cmd: 'dist-prod/server-prod.js',
    env: { PROMETHEUS_SERVICE: 'core', CORE_HTTP_PORT: '8787' },
  };
  const GOOD = {
    User: '10010:10010',
    Entrypoint: ['docker-entrypoint.sh'],
    Cmd: ['node', 'dist-prod/server-prod.js'],
    Env: [
      'PATH=/usr/local/bin:/bin',
      'NODE_VERSION=24.22.3',
      'YARN_VERSION=1.22.22',
      'NODE_ENV=production',
      'CORE_HTTP_PORT=8787',
      'PROMETHEUS_SERVICE=core',
    ],
    Labels: { 'org.opencontainers.image.base.digest': PINNED },
  };
  const rules = (config: object, layers: readonly string[] = [...BASE.layers, 'sha256:l3'], base = BASE) =>
    checkConfig({ config, pinnedBase: PINNED, role: 'core', entry: ENTRY, base, layers }).map((v) => v.rule);

  it('CONTROL: the real shape of a core image passes every config rule', () => {
    expect(rules(GOOD)).toEqual([]);
  });

  it('files over the scan limit are refused, never skipped; only first-party files that need a scan are subject to it', () => {
    expect(
      checkSize({ path: 'app/dist-prod/big.js', size: MAX_SCANNED_BYTES + 1 }).map((v) => v.rule),
    ).toEqual(['file-unscanned']);
    expect(checkSize({ path: 'srv/dist/app/assets/big.json', size: MAX_SCANNED_BYTES + 1 })).toHaveLength(1);
    expect(checkSize({ path: 'app/dist-prod/big.js', size: MAX_SCANNED_BYTES })).toEqual([]);
    // third-party and binary files are not content-scanned, so their size is not a scan failure
    expect(
      checkSize({ path: 'app/node_modules/.pnpm/x/node_modules/y/big.js', size: MAX_SCANNED_BYTES * 3 }),
    ).toEqual([]);
    expect(checkSize({ path: 'usr/bin/caddy', size: MAX_SCANNED_BYTES * 3 })).toEqual([]);
  });

  it('the environment is an allow-list of names AND values: an unknown name, a changed value, a mode and a key-shaped value are each refused', () => {
    const withEnv = (...extra: string[]) => ({ ...GOOD, Env: [...GOOD.Env, ...extra] });
    expect(rules(withEnv('FEATURE_FLAG=on'))).toEqual(['env-name-not-allowed']);
    expect(
      rules({
        ...GOOD,
        Env: GOOD.Env.map((e) => (e === 'NODE_ENV=production' ? 'NODE_ENV=development' : e)),
      }),
    ).toEqual(['env-value-not-allowed']);
    expect(
      rules({ ...GOOD, Env: GOOD.Env.map((e) => (e === 'CORE_HTTP_PORT=8787' ? 'CORE_HTTP_PORT=9' : e)) }),
    ).toEqual(['env-value-not-allowed']);
    // a rehearsal mode or a vendor key under an innocent name (not on the allow-list either)
    expect(rules(withEnv('VENDOR_MODE=rehearsal')).sort()).toEqual([
      'env-mode-value',
      'env-name-not-allowed',
    ]);
    expect(rules(withEnv('AI_MODE=replay')).sort()).toEqual(['env-mode-value', 'env-name-not-allowed']);
    expect(rules(withEnv('INFRA_PROFILE=dev-test')).sort()).toEqual([
      'env-mode-value',
      'env-name-not-allowed',
    ]);
    expect(rules(withEnv('NOTE=sk_live_INERTCONTROL')).sort()).toEqual([
      'env-name-not-allowed',
      'env-secret-value',
    ]);
    // an allowed name may not carry a mode or key either
    expect(
      rules({
        ...GOOD,
        Env: GOOD.Env.map((e) => (e === 'PROMETHEUS_SERVICE=core' ? 'PROMETHEUS_SERVICE=replay' : e)),
      }),
    ).toEqual(expect.arrayContaining(['env-value-not-allowed', 'env-mode-value']));
    // one role's variable is not another's: ops-api's port on a core image
    expect(rules(withEnv('OPS_API_HTTP_PORT=8788'))).toEqual(['env-name-not-allowed']);
  });

  it('the entries run by path are in the core image: present under /app passes, a missing one is named (the restore replay)', () => {
    const rows = JSON.parse(readFileSync(join(REPO, 'deploy/images/image-entries.json'), 'utf8')) as Record<
      string,
      ImageEntry
    >;
    const entry = rows['core'];
    expect(entry?.oneShots).toContain('dist-prod/prod-restore-replay.js');
    expect(entry?.oneShots).toContain('dist-prod/prod-erasures-export.js');
    const paths = [
      'app/dist-prod/prod-ticket-counts.js',
      './app/dist-prod/prod-restore-replay.js',
      'app/dist-prod/prod-erasures-export.js',
    ];
    expect(checkOneShots({ entry, paths })).toEqual([]);
    expect(checkOneShots({ entry, paths: paths.slice(0, 1) }).map((v) => [v.rule, v.path])).toEqual([
      ['one-shot-missing', 'app/dist-prod/prod-restore-replay.js'],
      ['one-shot-missing', 'app/dist-prod/prod-erasures-export.js'],
    ]);
  });

  it("Cmd and Entrypoint are the role's: another entry file, a shell, or a different entrypoint is refused", () => {
    expect(rules({ ...GOOD, Cmd: ['node', 'dist-prod/ops-server-prod.js'] })).toEqual(['cmd-mismatch']);
    expect(rules({ ...GOOD, Cmd: ['sh'] })).toEqual(['cmd-mismatch']);
    expect(rules({ ...GOOD, Cmd: null })).toEqual(['cmd-mismatch']);
    expect(rules({ ...GOOD, Entrypoint: ['sh', '-c', 'node dist-prod/server-prod.js'] })).toEqual([
      'entrypoint-mismatch',
    ]);
    expect(rules({ ...GOOD, Entrypoint: null })).toEqual(['entrypoint-mismatch']);
  });

  it('the base pin is checked against the REAL base: a correct-looking label over other layers is refused, an extension of the base passes', () => {
    expect(rules(GOOD, ['sha256:other', 'sha256:l2'])).toEqual(['base-layers']);
    expect(rules(GOOD, ['sha256:l1'])).toEqual(['base-layers']);
    expect(rules(GOOD, [])).toEqual(['base-layers']);
    expect(rules(GOOD, [...BASE.layers])).toEqual([]);
    // an empty base is never "a prefix of everything"
    expect(rules(GOOD, ['sha256:l1'], { ...BASE, layers: [] })).toEqual(['base-layers']);
    // a lying label is still its own rule
    expect(rules({ ...GOOD, Labels: { 'org.opencontainers.image.base.digest': 'sha256:0' } })).toEqual([
      'base-label',
    ]);
  });

  it("key and certificate files are refused by name anywhere except the base image's trust store, and private key bytes in first-party files", () => {
    for (const bad of [
      'app/dist-prod/server.pem',
      'srv/dist/app/tls.key',
      'app/node_modules/pkg/fixtures/client.p12',
      'home/node/.ssh/id_ed25519',
      'tmp/store.jks',
    ])
      expect(
        checkPath(bad).map((v) => v.rule),
        bad,
      ).toContain('key-file-path');
    for (const bad of ['app/.env', 'app/.env.production', 'srv/.env.local'])
      expect(
        checkPath(bad).map((v) => v.rule),
        bad,
      ).toEqual(['env-file-path']);
    for (const good of [
      'etc/ssl/cert.pem',
      'etc/ssl1.1/cert.pem',
      'etc/ssl/certs/ca-certificates.crt',
      'usr/share/ca-certificates/mozilla/x.crt',
      'app/dist-prod/server-prod.js',
      'app/environment.js',
    ])
      expect(
        checkPath(good).filter((v) => v.code === 'IMAGE_KEY_MATERIAL'),
        good,
      ).toEqual([]);
    expect(
      contentViolations('app/dist-prod/x.json', `${PRIVATE_KEY_HEADER}\nINERT\n`).map((v) => v.rule),
    ).toEqual(['private-key-bytes']);
    expect(
      contentViolations('app/dist-prod/x.json', ['-----BEGIN RSA ', 'PRIVATE KEY-----'].join('')).map(
        (v) => v.rule,
      ),
    ).toEqual(['private-key-bytes']);
    expect(
      contentViolations('app/dist-prod/x.json', '-----BEGIN CERTIFICATE-----').map((v) => v.rule),
    ).toEqual([]);
    expect(contentViolations('app/node_modules/.pnpm/x/node_modules/y/a.js', PRIVATE_KEY_HEADER)).toEqual([]);
  });
});

describe('[R1 early read M-11] the allow-list of what an image carries (one list, three users)', () => {
  const allow = IMAGE_ALLOWLIST;

  it('a package with local code keeps only listed dist entries, and a new local directory is refused until it is named', () => {
    const p = (entry: string) =>
      `app/node_modules/.pnpm/x/node_modules/@prometheus/infra-adapters/dist/${entry}`;
    expect(checkPath(p('valkey/index.js')).map((v) => v.rule)).toEqual([]);
    expect(checkPath(p('valkey/index.d.ts.map')).map((v) => v.rule)).toEqual(['source-map-file']);
    for (const entry of ['local/index.js', 'testing/index.js', 'fakes/index.js', 'replay.js'])
      expect(
        checkPath(p(entry)).map((v) => v.rule),
        entry,
      ).toContain('package-entry-unlisted');
    const c = (entry: string) => `app/node_modules/@prometheus/config/dist/${entry}`;
    expect(checkPath(c('core.js'))).toEqual([]);
    expect(checkPath(c('core.d.ts'))).toEqual([]);
    expect(checkPath(c('explicit-settings.js'))).toEqual([]);
    expect(checkPath(c('dev-core.js')).map((v) => v.rule)).toContain('package-entry-unlisted');
    expect(checkPath(c('dev-core.d.ts')).map((v) => v.rule)).toContain('package-entry-unlisted');
    // a package the list does not name is not constrained (it has no local code)
    expect(checkPath('app/node_modules/@prometheus/ai/dist/anything/x.js')).toEqual([]);
  });

  it('the allow-list names exactly what each package exports in production: every export it keeps points into a listed entry, and the three local keys are never exported', () => {
    expect(allow.neverExported).toEqual(['./dev', './local', './testing']);
    for (const pkg of ['config', 'infra-adapters']) {
      const manifest = JSON.parse(readFileSync(join(REPO, 'packages', pkg, 'package.json'), 'utf8')) as {
        name: string;
        exports: Record<string, { default?: string }>;
      };
      const listed = allow.packages[manifest.name]?.dist ?? [];
      expect(listed.length, pkg).toBeGreaterThan(0);
      for (const [key, target] of Object.entries(manifest.exports)) {
        if (allow.neverExported.includes(key)) continue;
        const entry = /^\.\/dist\/([^/]+?)(?:\/|\.js$)/.exec(target.default ?? '')?.[1];
        expect(listed, `${manifest.name} ${key} -> ${target.default}`).toContain(entry);
      }
    }
  });

  it('[T8-P17.3] every workspace package the images of core, curator and migrate are built from is in the build context', () => {
    const packagesOf = (dir: string): string[] => {
      const manifest = JSON.parse(readFileSync(join(REPO, dir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
      };
      return Object.entries(manifest.dependencies ?? {})
        .filter(([, version]) => version.startsWith('workspace:'))
        .map(([name]) => `packages/${name.replace('@prometheus/', '')}`);
    };
    const needed = new Set<string>();
    const visit = (dir: string): void => {
      for (const next of packagesOf(dir))
        if (!needed.has(next)) {
          needed.add(next);
          visit(next);
        }
    };
    for (const app of ['apps/core', 'apps/wiki-curator', 'apps/migrate']) visit(app);
    const context = readFileSync(join(REPO, 'deploy/images/Dockerfile.dockerignore'), 'utf8').split(/\r?\n/);
    const missing = (lines: readonly string[]): string[] =>
      [...needed].filter((dir) => !lines.includes(`!/${dir}`));
    expect(missing(context)).toEqual([]);
    // CONTROL: a package forgotten in the list is named
    expect(missing(context.filter((line) => line !== '!/packages/erasures-export'))).toEqual([
      'packages/erasures-export',
    ]);
  });

  it('a package manifest that still exports a local key is refused', () => {
    const manifest = (exportsMap: object) =>
      contentViolations(
        'app/node_modules/.pnpm/x/node_modules/@prometheus/infra-adapters/package.json',
        JSON.stringify({ name: '@prometheus/infra-adapters', exports: exportsMap }),
      ).map((v) => v.rule);
    expect(manifest({ './local': './dist/local/index.js' })).toEqual(['manifest-local-export']);
    expect(manifest({ './testing': './dist/testing/index.js', './dev': './x' })).toEqual([
      'manifest-local-export',
      'manifest-local-export',
    ]);
    expect(manifest({ './smtp': './dist/smtp/index.js' })).toEqual([]);
  });
});

describe('[R1 HIGH-2a] the Caddy binary rule reports, it never aborts', () => {
  it('an image without usr/bin/caddy is a caddy-binary violation (IMAGE_UNPINNED); the same bytes as the pinned image are none; other bytes are one', () => {
    expect(checkCaddyBinary({ actual: undefined, expected: 'b' })).toEqual([
      {
        code: 'IMAGE_UNPINNED',
        rule: 'caddy-binary',
        path: 'usr/bin/caddy',
        detail: 'usr/bin/caddy is not in the image',
      },
    ]);
    expect(checkCaddyBinary({ actual: 'b', expected: 'b' })).toEqual([]);
    expect(checkCaddyBinary({ actual: 'a', expected: 'b' }).map((v) => v.rule)).toEqual(['caddy-binary']);
  });
});

describe('[T8-P6-2] private JWKs and Stripe literals in first-party files', () => {
  const rulesOf = (path: string, text: string) => contentViolations(path, text).map((v) => v.rule);

  it('a private JWK is refused as a JSON file, an object literal, JSON inside a JSON string and an oct key; a public JWK and a bare kty are not', () => {
    const ec = { kty: 'EC', crv: 'P-256', x: MEMBER, y: MEMBER, d: MEMBER };
    expect(rulesOf('app/dist-prod/k.json', jwk(ec))).toEqual(['private-jwk-bytes']);
    expect(rulesOf('app/dist-prod/k.jwk', jwk(ec))).toEqual(['private-jwk-bytes']);
    expect(rulesOf('app/dist-prod/k.js', `export const key = { kty: 'EC', d: '${MEMBER}' };`)).toEqual([
      'private-jwk-bytes',
    ]);
    expect(rulesOf('app/dist-prod/k.json', JSON.stringify({ wrapped: jwk(ec) }))).toEqual([
      'private-jwk-bytes',
    ]);
    expect(rulesOf('app/dist-prod/k.json', jwk({ kty: 'oct', k: MEMBER }))).toEqual(['private-jwk-bytes']);
    expect(rulesOf('app/dist-prod/k.json', jwk({ kty: 'RSA', n: MEMBER, e: 'AQAB', d: MEMBER }))).toEqual([
      'private-jwk-bytes',
    ]);
    // CONTROL: the same key without its private member, a `d` that is not a key, and a bare type are clean
    expect(rulesOf('app/dist-prod/k.json', jwk({ kty: 'EC', crv: 'P-256', x: MEMBER, y: MEMBER }))).toEqual(
      [],
    );
    expect(rulesOf('app/dist-prod/k.json', jwk({ kty: 'EC', d: 'short' }))).toEqual([]);
    expect(rulesOf('app/dist-prod/k.json', jwk({ kty: 'EC', x: MEMBER, k: MEMBER }))).toEqual([]);
    expect(rulesOf('app/dist-prod/k.json', '{"type":"module","kty":"EC"}')).toEqual([]);
    // a third-party package is path-checked only
    expect(rulesOf('app/node_modules/jose/dist/k.json', jwk({ kty: 'EC', d: MEMBER }))).toEqual([]);
  });

  it('a live Stripe key (secret or restricted) and a webhook secret are refused in js, json and html; the prefixes alone and a test key are not', () => {
    expect(rulesOf('app/dist-prod/a.js', `const k = '${SK_LIVE}';`)).toEqual(['stripe-live-key-bytes']);
    expect(rulesOf('app/dist-prod/a.json', `{"key":"${RK_LIVE}"}`)).toEqual(['stripe-live-key-bytes']);
    expect(rulesOf('app/dist-prod/a.mjs', `signing = "${WHSEC}"`)).toEqual(['webhook-secret-bytes']);
    expect(rulesOf('srv/dist/app/x.html', `<script>var s='${WHSEC}'</script>`)).toEqual([
      'webhook-secret-bytes',
    ]);
    // CONTROL: how the production code names the shapes is not a literal of one
    expect(
      rulesOf('app/dist-prod/a.js', "if (!key.startsWith('sk_live_')) throw new Error('whsec_ expected');"),
    ).toEqual([]);
    expect(rulesOf('app/dist-prod/a.js', "const t = 'sk_test_INERTTESTVALUE0123';")).toEqual([]);
    expect(rulesOf('app/node_modules/stripe/lib/a.js', `const k = '${SK_LIVE}';`)).toEqual([]);
  });
});

describe('[T8-P6-2] key material that one layer adds and a later one removes', () => {
  const rules = (...layers: LayerEntry[][]) =>
    checkLayerResidue({ layers: layersOf(...layers) }).map((v) => `${v.rule}:${v.path}`);
  const key = { path: KEY_PATH, text: `${PRIVATE_KEY_HEADER}\nINERT\n` };

  it('a file deleted by a later layer, its directory deleted, its directory replaced, or the file overwritten with other bytes is residue', () => {
    expect(rules([key], [{ path: 'app/dist-prod/.wh.residue-key.json' }])).toEqual([
      `layer-residue:${KEY_PATH}`,
    ]);
    expect(rules([key], [{ path: 'app/.wh.dist-prod' }])).toEqual([`layer-residue:${KEY_PATH}`]);
    expect(rules([key], [{ path: 'app/dist-prod/.wh..wh..opq' }])).toEqual([`layer-residue:${KEY_PATH}`]);
    expect(rules([key], [{ path: KEY_PATH, text: '{}' }])).toEqual([`layer-residue:${KEY_PATH}`]);
    // not the next layer only: any later one
    expect(
      rules([key], [{ path: 'app/x.js', text: '1' }], [{ path: 'app/dist-prod/.wh.residue-key.json' }]),
    ).toEqual([`layer-residue:${KEY_PATH}`]);
    // a private JWK and a Stripe literal are residue too, not only a PEM block
    const jwkFile = { path: 'app/dist-prod/k.json', text: jwk({ kty: 'EC', d: MEMBER }) };
    const stripeFile = { path: 'app/dist-prod/s.js', text: `const k = '${SK_LIVE}';` };
    expect(
      rules(
        [jwkFile, stripeFile],
        [{ path: 'app/dist-prod/.wh.k.json' }, { path: 'app/dist-prod/.wh.s.js' }],
      ),
    ).toEqual(['layer-residue:app/dist-prod/k.json', 'layer-residue:app/dist-prod/s.js']);
  });

  it('CONTROLS: a key that stays, the same bytes written again, a deletion before the add, and a deleted file with no key in it are not residue', () => {
    expect(rules([key], [{ path: 'app/x.js', text: '1' }])).toEqual([]);
    expect(rules([key], [{ path: KEY_PATH, text: key.text }])).toEqual([]);
    expect(rules([{ path: 'app/dist-prod/.wh.residue-key.json' }], [key])).toEqual([]);
    expect(
      rules(
        [{ path: 'app/dist-prod/cache.js', text: 'const a = 1;' }],
        [{ path: 'app/dist-prod/.wh.cache.js' }],
      ),
    ).toEqual([]);
    expect(
      rules([{ path: 'var/cache/apk/index', text: 'x' }], [{ path: 'var/cache/apk/.wh.index' }]),
    ).toEqual([]);
  });

  it("a layer shares the base when its diff ids start with the base's: only those leading layers are skipped", () => {
    expect(sharedLayerCount(['a', 'b'], ['a', 'b', 'c', 'd'])).toBe(2);
    expect(sharedLayerCount(['a', 'b'], ['a', 'x', 'c'])).toBe(1);
    expect(sharedLayerCount(['a', 'b'], ['x', 'a', 'b'])).toBe(0);
    expect(sharedLayerCount(['a', 'b', 'c'], ['a', 'b'])).toBe(2);
  });
});
