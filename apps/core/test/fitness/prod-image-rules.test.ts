import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CODES,
  DEV_PASSWORD_EXEMPTION,
  checkConfig,
  checkContent,
  checkPath,
  needsContent,
} from '../../../../scripts/prod-image-rules.mjs';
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
const content = (path: string, text: string, role = 'core') =>
  checkContent({
    role,
    path,
    sha256: createHash('sha256').update(text).digest('hex'),
    content: Buffer.from(text),
  }).map((v) => v.code);

describe('[ADR-S-T8-03] prod-image rules', () => {
  it('every code has a rule that raises it', () => {
    const raised = new Set<string>([
      ...checkConfig({ config: { User: '', Env: ['API_KEY=x'], Labels: {} }, pinnedBase: PINNED }).map(
        (v) => v.code,
      ),
      ...[
        'app/node_modules/@prometheus/infra-adapters/dist/local/x.js',
        'app/a.js.map',
        'app/packages/runtime-config/dev/x.js',
        'app/cassettes/a.json',
      ].flatMap((p) => checkPath(p).map((v) => v.code)),
      ...content('app/dist-prod/a.js', "'/api/v1/dev/x' dev_app_core stripe-fake"),
    ]);
    expect([...raised].sort()).toEqual([...CODES].sort());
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
    // the dev-core path rule alone (no MOCK_OIDC bytes needed): reported as IMAGE_LOCAL_FAKE
    expect(checkPath('app/node_modules/@prometheus/config/dist/dev-core.js').map((v) => v.code)).toEqual([
      'IMAGE_LOCAL_FAKE',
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

describe('[ADR-S-T8-03, T8 P5b-3] the edge image', () => {
  const CADDY = 'sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0';
  const edgeConfig = {
    ...goodConfig,
    User: '10013:10013',
    Labels: { ...goodConfig.Labels, 'com.prometheus.edge.caddy.digest': CADDY },
  };
  const codes = (config: object, role = 'edge') =>
    checkConfig({ config, pinnedBase: PINNED, role, pinnedCaddy: CADDY }).map((v) => `${v.code} ${v.path}`);

  it('the edge role pins the Caddy digest too: a missing or different label is refused, other roles do not need it', () => {
    expect(codes(edgeConfig)).toEqual([]);
    expect(codes(goodConfig)).toEqual(['IMAGE_UNPINNED Config.Labels.com.prometheus.edge.caddy.digest']);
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
