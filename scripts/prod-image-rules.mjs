/**
 * The rules of `pnpm prod-image-check` (ADR-S-T8-03, A1 M-11, CONDITIONS P4), as pure functions over what an image contains. No docker, no tar here: `prod-image-check.mjs` feeds
 * these rules from `docker inspect` and `docker export`, and the unit test feeds them hand-made entries, including the one-violation-per-code bad image's expectations.
 * Every violation carries one of CODES; a code with no rule that can raise it is a defect, which the test asserts.
 */
export const CODES = Object.freeze([
  'IMAGE_LOCAL_FAKE',
  'IMAGE_DEV_ROUTE',
  'IMAGE_DEV_PASSWORD',
  'IMAGE_SOURCE_MAP',
  'IMAGE_ROOT_USER',
  'IMAGE_UNPINNED',
  'IMAGE_SECRET_ENV',
  'IMAGE_CASSETTE',
  'IMAGE_TEST_HOOK',
  'IMAGE_RUNTIME_CONFIG_DEV',
]);

/** The one exempt file: migration 0001 carries the public dev passwords and is frozen; `role-bootstrap` rotates them before any service starts (F-17). Exact path AND hash. */
export const DEV_PASSWORD_EXEMPTION = Object.freeze({
  role: 'migrate',
  pathPattern: /^app\/db\/migrations\/202611260001_[a-z0-9_]+\.sql$/,
  sha256: '2c73045f81fd081ed18be32c289a890614e94be804beb6689762f26251dce8f7',
});

const TEXT_SCANNED = /\.(?:m?js|cjs|html)$/;
const PASSWORD_SCANNED = /\.(?:m?js|cjs|html|sql|json|ya?ml|env|sh)$/;
const DEV_ROUTE = Buffer.from('/api/v1/dev/');
const SOURCE_MAP_URL = /sourceMappingURL=/;
const DEV_PASSWORD = /\bdev_(?:app_core|wiki_writer|[a-z][a-z0-9_]{2,})\b/;
const TEST_HOOKS = ['x-test-', 'stripe-fake', 'turnstile-fake', 'MOCK_OIDC'];
const SECRET_ENV_NAME = /(?:PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE|API_?KEY|CREDENTIAL)/i;
/** a name that only POINTS to a secret file (`X_FILE`) or states a path is not a secret */
const ENV_POINTER = /(?:_FILE|_PATH|_DIR)$/;

const norm = (path) => path.replace(/^\.?\//, '');

/**
 * Our code: files under /app outside node_modules, and the workspace packages (`@prometheus/*`) inside it; and the three built web origins the edge image serves (`/srv/dist`, T8 P5b-3: the
 * P3 builds are ours and are scanned like the services). Third-party packages are checked by path rows only (they legitimately name things like `dev_dependencies`).
 */
const isFirstParty = (path) =>
  /^srv\/dist\//.test(path) ||
  (/^app\//.test(path) &&
    (!/(?:^|\/)node_modules\//.test(path) || /(?:^|\/)node_modules\/@prometheus\//.test(path)));

/** The edge image carries a second pinned base: Caddy's binary is copied from this image digest (`deploy/images/base-digests.json` `caddy`). */
export const CADDY_DIGEST_LABEL = 'com.prometheus.edge.caddy.digest';

/** Path rows. `path` is the in-image path without a leading slash. */
export function checkPath(path) {
  const p = norm(path);
  const out = [];
  if (
    /(?:^|\/)infra-adapters\/(?:.*\/)?local(?:\/|$)/.test(p) ||
    /(?:^|\/)composition\/dev[^/]*/.test(p) ||
    /(?:^|\/)dev-routes[^/]*/.test(p) ||
    /(?:^|\/)mock-oidc(?:[^/]*)(?:\/|$)/.test(p)
  )
    out.push({
      code: 'IMAGE_LOCAL_FAKE',
      path: p,
      detail: 'a local adapter, dev composition, dev route or mock-oidc file is in the image',
    });
  if (/(?:^|\/)config\/dist\/dev-core(?:[.\/]|$)/.test(p))
    out.push({
      code: 'IMAGE_LOCAL_FAKE',
      path: p,
      detail: 'the dev-test config loader (@prometheus/config/dev) is in the image',
    });
  if (/\.map$/.test(p))
    out.push({ code: 'IMAGE_SOURCE_MAP', path: p, detail: 'a source map is in the image' });
  if (/(?:^|\/)runtime-config\/dev(?:\/|$)/.test(p))
    out.push({
      code: 'IMAGE_RUNTIME_CONFIG_DEV',
      path: p,
      detail: 'packages/runtime-config/dev is in the image',
    });
  if (/(?:^|\/)cassettes?(?:\/|$)/.test(p) || /\.cassette(?:\.[a-z]+)?$/.test(p))
    out.push({ code: 'IMAGE_CASSETTE', path: p, detail: 'a recorded model cassette is in the image' });
  return out;
}

/** Content rows. `content` is a Buffer of the whole file (only for the extensions the rows scan). */
export function checkContent({ role, path, sha256, content }) {
  const p = norm(path);
  if (!isFirstParty(p)) return [];
  const out = [];
  if (TEXT_SCANNED.test(p) && content.includes(DEV_ROUTE))
    out.push({ code: 'IMAGE_DEV_ROUTE', path: p, detail: 'bytes /api/v1/dev/ in a js or html file' });
  if (TEXT_SCANNED.test(p) && SOURCE_MAP_URL.test(content.toString('latin1')))
    out.push({ code: 'IMAGE_SOURCE_MAP', path: p, detail: 'sourceMappingURL= in a js file' });
  if (PASSWORD_SCANNED.test(p) && DEV_PASSWORD.test(content.toString('latin1'))) {
    const exempt =
      role === DEV_PASSWORD_EXEMPTION.role &&
      DEV_PASSWORD_EXEMPTION.pathPattern.test(p) &&
      sha256 === DEV_PASSWORD_EXEMPTION.sha256;
    if (!exempt) out.push({ code: 'IMAGE_DEV_PASSWORD', path: p, detail: 'a dev_ password literal' });
  }
  if (TEXT_SCANNED.test(p)) {
    const text = content.toString('latin1');
    const hit = TEST_HOOKS.find((needle) => text.includes(needle));
    if (hit !== undefined)
      out.push({ code: 'IMAGE_TEST_HOOK', path: p, detail: `test hook bytes "${hit}" in a js file` });
  }
  return out;
}

/** Config rows from `docker inspect` (`Config` of the image), the pinned base digest and, for the edge role, the pinned Caddy digest. */
export function checkConfig({ config, pinnedBase, role, pinnedCaddy }) {
  const out = [];
  const user = (config.User ?? '').trim();
  const uid = user.split(':')[0];
  if (user === '' || uid === '0' || uid === 'root')
    out.push({
      code: 'IMAGE_ROOT_USER',
      path: 'Config.User',
      detail: `user is "${user}" (must be set and not root)`,
    });
  const base = config.Labels?.['org.opencontainers.image.base.digest'];
  if (base !== pinnedBase)
    out.push({
      code: 'IMAGE_UNPINNED',
      path: 'Config.Labels',
      detail: `base digest label is ${base ?? 'missing'}, pinned is ${pinnedBase}`,
    });
  if (role === 'edge') {
    const caddy = config.Labels?.[CADDY_DIGEST_LABEL];
    if (caddy !== pinnedCaddy)
      out.push({
        code: 'IMAGE_UNPINNED',
        path: `Config.Labels.${CADDY_DIGEST_LABEL}`,
        detail: `caddy digest label is ${caddy ?? 'missing'}, pinned is ${pinnedCaddy}`,
      });
  }
  for (const entry of config.Env ?? []) {
    const eq = entry.indexOf('=');
    const name = entry.slice(0, eq);
    if (SECRET_ENV_NAME.test(name) && !ENV_POINTER.test(name))
      out.push({
        code: 'IMAGE_SECRET_ENV',
        path: `Config.Env.${name}`,
        detail: 'a secret-like environment variable is baked into the image',
      });
  }
  for (const [name, value] of Object.entries(config.Labels ?? {})) {
    if (SECRET_ENV_NAME.test(name) && !/^org\.opencontainers\./.test(name))
      out.push({
        code: 'IMAGE_SECRET_ENV',
        path: `Config.Labels.${name}`,
        detail: `a secret-like label (${String(value).length} bytes)`,
      });
  }
  return out;
}

/** Which entries the CLI must read into memory (everything else is checked by path only). */
export const needsContent = (path) => PASSWORD_SCANNED.test(norm(path)) && isFirstParty(norm(path));
