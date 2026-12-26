/**
 * The rules of `pnpm prod-image-check` (ADR-S-T8-03, A1 M-11, CONDITIONS P4, R1 early read M-10 and M-11), as pure functions over what an image contains. No docker, no tar here:
 * `prod-image-check.mjs` feeds these rules from `docker inspect` and `docker export`, and the unit test feeds them hand-made entries.
 * Every violation carries a `code` (what an operator reads) AND a `rule` (the one check that raised it). A rule with nothing that can raise it is a defect (the test asserts it), and the
 * failing control (`pnpm prod-image-check:control`) must see EVERY rule of a scope reported against the bad image: deleting one rule fails the control even when another rule shares its code.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The list of what a production image may carry of the packages with local code (`deploy/images/image-allowlist.json`), shared with the Dockerfile's prune step. */
export const IMAGE_ALLOWLIST = JSON.parse(
  readFileSync(join(HERE, '..', 'deploy', 'images', 'image-allowlist.json'), 'utf8'),
);

/** Every rule: its id, the code an operator sees, and the scope a control must run it in (`any`: against the bad image under role `core`; the others need their role or pair). */
export const RULES = Object.freeze([
  { id: 'local-adapters-dir', code: 'IMAGE_LOCAL_FAKE', scope: 'any' },
  { id: 'dev-composition', code: 'IMAGE_LOCAL_FAKE', scope: 'any' },
  { id: 'dev-routes-file', code: 'IMAGE_LOCAL_FAKE', scope: 'any' },
  { id: 'mock-oidc-file', code: 'IMAGE_LOCAL_FAKE', scope: 'any' },
  { id: 'dev-core-loader', code: 'IMAGE_LOCAL_FAKE', scope: 'any' },
  { id: 'manifest-local-export', code: 'IMAGE_LOCAL_FAKE', scope: 'any' },
  { id: 'package-entry-unlisted', code: 'IMAGE_UNLISTED_FILE', scope: 'any' },
  { id: 'source-map-file', code: 'IMAGE_SOURCE_MAP', scope: 'any' },
  { id: 'source-map-comment', code: 'IMAGE_SOURCE_MAP', scope: 'any' },
  { id: 'runtime-config-dev', code: 'IMAGE_RUNTIME_CONFIG_DEV', scope: 'any' },
  { id: 'cassette-dir', code: 'IMAGE_CASSETTE', scope: 'any' },
  { id: 'cassette-file', code: 'IMAGE_CASSETTE', scope: 'any' },
  { id: 'key-file-path', code: 'IMAGE_KEY_MATERIAL', scope: 'any' },
  { id: 'env-file-path', code: 'IMAGE_KEY_MATERIAL', scope: 'any' },
  { id: 'private-key-bytes', code: 'IMAGE_KEY_MATERIAL', scope: 'any' },
  { id: 'private-jwk-bytes', code: 'IMAGE_KEY_MATERIAL', scope: 'any' },
  { id: 'stripe-live-key-bytes', code: 'IMAGE_KEY_MATERIAL', scope: 'any' },
  { id: 'webhook-secret-bytes', code: 'IMAGE_KEY_MATERIAL', scope: 'any' },
  { id: 'layer-residue', code: 'IMAGE_LAYER_RESIDUE', scope: 'any' },
  { id: 'dev-route-bytes', code: 'IMAGE_DEV_ROUTE', scope: 'any' },
  { id: 'dev-password', code: 'IMAGE_DEV_PASSWORD', scope: 'any' },
  { id: 'test-hook-x-test', code: 'IMAGE_TEST_HOOK', scope: 'any' },
  { id: 'test-hook-stripe-fake', code: 'IMAGE_TEST_HOOK', scope: 'any' },
  { id: 'test-hook-turnstile-fake', code: 'IMAGE_TEST_HOOK', scope: 'any' },
  { id: 'test-hook-mock-oidc', code: 'IMAGE_TEST_HOOK', scope: 'any' },
  { id: 'file-unscanned', code: 'IMAGE_FILE_UNSCANNED', scope: 'any' },
  { id: 'user-root', code: 'IMAGE_ROOT_USER', scope: 'any' },
  { id: 'base-label', code: 'IMAGE_UNPINNED', scope: 'any' },
  { id: 'base-layers', code: 'IMAGE_UNPINNED', scope: 'any' },
  { id: 'env-name-not-allowed', code: 'IMAGE_ENV_NOT_ALLOWED', scope: 'any' },
  { id: 'env-value-not-allowed', code: 'IMAGE_ENV_NOT_ALLOWED', scope: 'any' },
  { id: 'env-mode-value', code: 'IMAGE_ENV_NOT_ALLOWED', scope: 'any' },
  { id: 'env-secret-name', code: 'IMAGE_SECRET_ENV', scope: 'any' },
  { id: 'env-secret-value', code: 'IMAGE_SECRET_ENV', scope: 'any' },
  { id: 'label-secret', code: 'IMAGE_SECRET_ENV', scope: 'any' },
  { id: 'entrypoint-mismatch', code: 'IMAGE_ENTRY_MISMATCH', scope: 'any' },
  { id: 'cmd-mismatch', code: 'IMAGE_ENTRY_MISMATCH', scope: 'any' },
  { id: 'one-shot-missing', code: 'IMAGE_ENTRY_MISMATCH', scope: 'any' },
  { id: 'caddy-label', code: 'IMAGE_UNPINNED', scope: 'edge' },
  { id: 'caddy-binary', code: 'IMAGE_UNPINNED', scope: 'edge' },
  { id: 'web-build-label', code: 'IMAGE_WEB_BUILD_MISMATCH', scope: 'web-ssr' },
  { id: 'web-build-pair-label', code: 'IMAGE_WEB_BUILD_MISMATCH', scope: 'web-ssr' },
  { id: 'web-build-pair-id', code: 'IMAGE_WEB_BUILD_MISMATCH', scope: 'web-ssr' },
  { id: 'ssr-client-files', code: 'IMAGE_SSR_CLIENT_FILES', scope: 'web-ssr' },
]);

export const RULE_IDS = Object.freeze(RULES.map((r) => r.id));
/** Every code, in the order its first rule appears. */
export const CODES = Object.freeze([...new Set(RULES.map((r) => r.code))]);
/** Codes only a role-specific scan can raise (the web images and the edge). */
export const ROLE_ONLY_CODES = Object.freeze(['IMAGE_SSR_CLIENT_FILES', 'IMAGE_WEB_BUILD_MISMATCH']);
/** The rules a control runs against the bad image under one role (`any` for the role-independent ones). */
export const rulesOfScope = (scope) => RULES.filter((r) => r.scope === scope).map((r) => r.id);

const CODE_OF = new Map(RULES.map((r) => [r.id, r.code]));
/** A violation for a rule: the code is the rule's, so a rule can never report a code it is not registered under. */
function violation(rule, path, detail) {
  const code = CODE_OF.get(rule);
  if (code === undefined) throw new Error(`prod-image-rules: unknown rule ${rule}`);
  return { code, rule, path, detail };
}

/** The one exempt file: migration 0001 carries the public dev passwords and is frozen; `role-bootstrap` rotates them before any service starts (F-17). Exact path AND hash. */
export const DEV_PASSWORD_EXEMPTION = Object.freeze({
  role: 'migrate',
  pathPattern: /^app\/db\/migrations\/202611260001_[a-z0-9_]+\.sql$/,
  sha256: '2c73045f81fd081ed18be32c289a890614e94be804beb6689762f26251dce8f7',
});

/** First-party files larger than this are never read into memory; they are REFUSED, not skipped (`file-unscanned`). */
export const MAX_SCANNED_BYTES = 16 * 1024 * 1024;

const TEXT_SCANNED = /\.(?:m?js|cjs|html)$/;
const PASSWORD_SCANNED = /\.(?:m?js|cjs|html|sql|json|jwk|ya?ml|env|sh)$/;
const DEV_ROUTE = Buffer.from('/api/v1/dev/');
const SOURCE_MAP_URL = /sourceMappingURL=/;
const DEV_PASSWORD = /\bdev_(?:app_core|wiki_writer|[a-z][a-z0-9_]{2,})\b/;
const PRIVATE_KEY_BYTES = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const TEST_HOOKS = [
  ['test-hook-x-test', 'x-test-'],
  ['test-hook-stripe-fake', 'stripe-fake'],
  ['test-hook-turnstile-fake', 'turnstile-fake'],
  ['test-hook-mock-oidc', 'MOCK_OIDC'],
];
const SECRET_ENV_NAME = /(?:PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE|API_?KEY|CREDENTIAL)/i;
/** a name that only POINTS to a secret file (`X_FILE`) or states a path is not a secret */
const ENV_POINTER = /(?:_FILE|_PATH|_DIR)$/;
/** The literals of Stripe credentials, by value: a live secret or restricted key, and a webhook signing secret (the file rows below; `SECRET_VALUE` is the same shapes in an environment value). */
const STRIPE_LIVE_KEY = /\b[sr]k_live_[A-Za-z0-9]{8,}/;
const WEBHOOK_SECRET = /\bwhsec_[A-Za-z0-9]{8,}/;
/** The shapes of credentials by VALUE, whatever the variable is called (names are free-form, values are not). */
const SECRET_VALUE =
  /(?:\b[sr]k_(?:live|test)_[A-Za-z0-9]{8,}|\bwhsec_[A-Za-z0-9]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b)/;
/**
 * A private JSON Web Key (RFC 7517) in a file: a `kty` member AND the private member of that type, whether the key is a JSON file, an object literal in a script or JSON inside a JSON string (the quotes may
 * be escaped). `d` is the private part of an EC, OKP or RSA key, `k` the whole key of an `oct` one; a public JWK (`x`, `y` or `n`, `e`) has neither.
 */
const JWK_QUOTE = '\\\\?["\']';
/** a member name, quoted (JSON) or bare (an object literal in a script) */
const jwkName = (name) => `(?:${JWK_QUOTE})?${name}(?:${JWK_QUOTE})?`;
const JWK_KTY = new RegExp(`${jwkName('kty')}\\s*:\\s*${JWK_QUOTE}(EC|RSA|OKP|oct)${JWK_QUOTE}`);
const jwkMember = (name) =>
  new RegExp(`(?<![A-Za-z0-9_$])${jwkName(name)}\\s*:\\s*${JWK_QUOTE}[A-Za-z0-9_-]{16,}${JWK_QUOTE}`);
const JWK_PRIVATE_D = jwkMember('d');
const JWK_SECRET_K = jwkMember('k');
const hasPrivateJwk = (text) => {
  const kty = JWK_KTY.exec(text)?.[1];
  return kty !== undefined && (JWK_PRIVATE_D.test(text) || (kty === 'oct' && JWK_SECRET_K.test(text)));
};
/** A vendor or AI mode that only a rehearsal may have must never be baked in. */
const MODE_VALUE = /(?:^|[^A-Za-z0-9])(?:rehearsal|replay|dev-test)(?:$|[^A-Za-z0-9])/i;
/** Key and certificate files by name: anywhere in an image, except under the base image's own certificate stores. */
const KEY_FILE = /\.(?:pem|key|p12|pfx|jks|keystore)$|(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)$/i;
const ENV_FILE = /(?:^|\/)\.env(?:\.[^/]*)?$/i;
/** Certificates the BASE image ships (`ca-certificates`): public trust anchors, not ours. */
const BASE_CERT_STORE =
  /^(?:etc\/ssl[0-9.]*\/|usr\/share\/ca-certificates\/|usr\/lib\/ssl\/|etc\/ca-certificates)/;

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

/** The label both web images carry (the caller's identity of the one web build) and the file that is its content proof (P5b-4a). */
export const WEB_BUILD_LABEL = 'com.prometheus.web-build';
export const WEB_BUILD_ID_PATH = 'app/web-build.id';

/** The SSR image renders from the server bundle only: prerendered HTML or a client tree in it means the wrong build stage was copied (the edge serves every static file). */
const SSR_CLIENT_FILE = /^app\/(?!(?:.*\/)?node_modules\/)(?:.*\.html?$|(?:.*\/)?client(?:\/|$))/;

const PACKAGE_ENTRY = /(?:^|\/)node_modules\/@prometheus\/([^/]+)\/dist\/([^/]+)/;
/** `ai.js`, `ai.d.ts`, `ai.js.map`, `ai.d.ts.map` are all the entry `ai` (the same rule the Dockerfile's prune step applies). */
const entryName = (file) =>
  file.replace(/(?:\.d)?\.(?:m?js|ts|cjs|mts)(?:\.map)?$/, '').replace(/\.map$/, '');

/** Path rows. `path` is the in-image path without a leading slash; `role` is the image's role (`web-ssr` adds the client-files row). */
export function checkPath(path, role, allowlist = IMAGE_ALLOWLIST) {
  const p = norm(path);
  const out = [];
  if (role === 'web-ssr' && SSR_CLIENT_FILE.test(p))
    out.push(
      violation(
        'ssr-client-files',
        p,
        'prerendered HTML or a client tree is in the web-ssr image (it ships dist/server only)',
      ),
    );
  if (/(?:^|\/)infra-adapters\/(?:.*\/)?local(?:\/|$)/.test(p))
    out.push(violation('local-adapters-dir', p, 'a local adapter directory is in the image'));
  if (/(?:^|\/)composition\/dev[^/]*/.test(p))
    out.push(violation('dev-composition', p, 'a dev composition file is in the image'));
  if (/(?:^|\/)dev-routes[^/]*/.test(p))
    out.push(violation('dev-routes-file', p, 'a dev route file is in the image'));
  if (/(?:^|\/)mock-oidc(?:[^/]*)(?:\/|$)/.test(p))
    out.push(violation('mock-oidc-file', p, 'a mock-oidc file is in the image'));
  if (/(?:^|\/)config\/dist\/dev-core(?:[.\/]|$)/.test(p))
    out.push(
      violation('dev-core-loader', p, 'the dev-test config loader (@prometheus/config/dev) is in the image'),
    );
  if (/\.map$/.test(p)) out.push(violation('source-map-file', p, 'a source map is in the image'));
  if (/(?:^|\/)runtime-config\/dev(?:\/|$)/.test(p))
    out.push(violation('runtime-config-dev', p, 'packages/runtime-config/dev is in the image'));
  if (/(?:^|\/)cassettes?(?:\/|$)/.test(p))
    out.push(violation('cassette-dir', p, 'a recorded model cassette directory is in the image'));
  if (/\.cassette(?:\.[a-z]+)?$/.test(p))
    out.push(violation('cassette-file', p, 'a recorded model cassette is in the image'));
  if (KEY_FILE.test(p) && !BASE_CERT_STORE.test(p))
    out.push(
      violation(
        'key-file-path',
        p,
        'a key or certificate file is in the image (secrets and PKI are mounted at run time)',
      ),
    );
  if (ENV_FILE.test(p)) out.push(violation('env-file-path', p, 'an environment file is in the image'));
  const entry = PACKAGE_ENTRY.exec(p);
  if (entry !== null) {
    const listed = allowlist.packages[`@prometheus/${entry[1]}`];
    if (listed !== undefined && !listed.dist.includes(entryName(entry[2] ?? '')))
      out.push(
        violation(
          'package-entry-unlisted',
          p,
          `${entry[2]} is not in deploy/images/image-allowlist.json for @prometheus/${entry[1]}: name it there if production needs it`,
        ),
      );
  }
  return out;
}

/** Size row: a first-party file that needs a content scan but is over the limit is a violation, never a silent skip. */
export function checkSize({ path, size }) {
  const p = norm(path);
  if (needsContent(p) && size > MAX_SCANNED_BYTES)
    return [
      violation(
        'file-unscanned',
        p,
        `${String(size)} bytes is over the ${String(MAX_SCANNED_BYTES)}-byte scan limit: the check refuses what it cannot read`,
      ),
    ];
  return [];
}

/** Content rows. `content` is a Buffer of the whole file (only for the extensions the rows scan). */
export function checkContent({ role, path, sha256, content }) {
  const p = norm(path);
  if (!isFirstParty(p)) return [];
  const out = [];
  if (TEXT_SCANNED.test(p) && content.includes(DEV_ROUTE))
    out.push(violation('dev-route-bytes', p, 'bytes /api/v1/dev/ in a js or html file'));
  if (TEXT_SCANNED.test(p) && SOURCE_MAP_URL.test(content.toString('latin1')))
    out.push(violation('source-map-comment', p, 'sourceMappingURL= in a js file'));
  if (PASSWORD_SCANNED.test(p) && DEV_PASSWORD.test(content.toString('latin1'))) {
    const exempt =
      role === DEV_PASSWORD_EXEMPTION.role &&
      DEV_PASSWORD_EXEMPTION.pathPattern.test(p) &&
      sha256 === DEV_PASSWORD_EXEMPTION.sha256;
    if (!exempt) out.push(violation('dev-password', p, 'a dev_ password literal'));
  }
  if (PASSWORD_SCANNED.test(p) && PRIVATE_KEY_BYTES.test(content.toString('latin1')))
    out.push(
      violation('private-key-bytes', p, 'private key bytes (a PEM private key block) in a first-party file'),
    );
  if (PASSWORD_SCANNED.test(p)) {
    const text = content.toString('latin1');
    if (hasPrivateJwk(text))
      out.push(
        violation(
          'private-jwk-bytes',
          p,
          'a private JSON Web Key (kty with its private member) in a first-party file',
        ),
      );
    if (STRIPE_LIVE_KEY.test(text))
      out.push(
        violation(
          'stripe-live-key-bytes',
          p,
          'a live Stripe key literal (sk_live_ or rk_live_) in a first-party file',
        ),
      );
    if (WEBHOOK_SECRET.test(text))
      out.push(
        violation(
          'webhook-secret-bytes',
          p,
          'a webhook signing secret literal (whsec_) in a first-party file',
        ),
      );
  }
  if (TEXT_SCANNED.test(p)) {
    const text = content.toString('latin1');
    for (const [rule, needle] of TEST_HOOKS)
      if (text.includes(needle)) out.push(violation(rule, p, `test hook bytes "${needle}" in a js file`));
  }
  const manifest = /(?:^|\/)node_modules\/@prometheus\/[^/]+\/package\.json$/.exec(p);
  if (manifest !== null) {
    let exportsMap;
    try {
      exportsMap = JSON.parse(content.toString('utf8')).exports;
    } catch {
      exportsMap = undefined;
    }
    if (exportsMap !== undefined && exportsMap !== null && typeof exportsMap === 'object')
      for (const key of IMAGE_ALLOWLIST.neverExported)
        if (key in exportsMap)
          out.push(violation('manifest-local-export', p, `the package manifest still exports ${key}`));
  }
  return out;
}

const sameList = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Config rows from `docker inspect` (`Config` of the image).
 *  - `pinnedBase`: the digest in `base-digests.json`; the image's own `org.opencontainers.image.base.digest` LABEL must equal it (`base-label`), AND, because that label is hand-written in the Dockerfile,
 *    the image's `RootFS.Layers` must begin with the layers of the REAL base image (`base-layers`, `layers` / `base.layers`).
 *  - `entry`: the role's row of `image-entries.json`: the `Cmd` must be `["node", entry.cmd]` and the `Entrypoint` must be the base image's own (`entrypoint-mismatch`, `cmd-mismatch`); its `env` names the
 *    only variables the image may set beyond the base's own and `NODE_ENV=production`; every other name is `env-name-not-allowed`, a different value `env-value-not-allowed`.
 *  - The secret-name, secret-value and mode-value rows stay as a belt over the allow-list.
 * `base` is `{ entrypoint, env, layers }` read from the real base image; `layers` is the image's own `RootFS.Layers`.
 */
export function checkConfig({ config, pinnedBase, role, pinnedCaddy, entry, base, layers }) {
  const out = [];
  const user = (config.User ?? '').trim();
  const uid = user.split(':')[0];
  if (user === '' || uid === '0' || uid === 'root')
    out.push(violation('user-root', 'Config.User', `user is "${user}" (must be set and not root)`));
  const label = config.Labels?.['org.opencontainers.image.base.digest'];
  if (label !== pinnedBase)
    out.push(
      violation(
        'base-label',
        'Config.Labels',
        `base digest label is ${label ?? 'missing'}, pinned is ${pinnedBase}`,
      ),
    );
  if (base !== undefined) {
    const own = layers ?? [];
    const prefixEqual = base.layers.length > 0 && base.layers.every((layer, i) => own[i] === layer);
    if (!prefixEqual)
      out.push(
        violation(
          'base-layers',
          'RootFS.Layers',
          'the image does not start with the layers of the pinned base image (the base digest label is not the base)',
        ),
      );
  }
  if (role === 'edge' || role === 'web-ssr') {
    const build = config.Labels?.[WEB_BUILD_LABEL];
    if (build === undefined || build === '')
      out.push(
        violation(
          'web-build-label',
          `Config.Labels.${WEB_BUILD_LABEL}`,
          'the web-build label is missing or empty (the edge and web-ssr must be built from one web build)',
        ),
      );
  }
  if (role === 'edge') {
    const caddy = config.Labels?.[CADDY_DIGEST_LABEL];
    if (caddy !== pinnedCaddy)
      out.push(
        violation(
          'caddy-label',
          `Config.Labels.${CADDY_DIGEST_LABEL}`,
          `caddy digest label is ${caddy ?? 'missing'}, pinned is ${pinnedCaddy}`,
        ),
      );
  }
  if (entry !== undefined && base !== undefined) {
    if (!sameList(config.Entrypoint, base.entrypoint))
      out.push(
        violation('entrypoint-mismatch', 'Config.Entrypoint', "the Entrypoint is not the base image's own"),
      );
    if (!sameList(config.Cmd, ['node', entry.cmd]))
      out.push(
        violation(
          'cmd-mismatch',
          'Config.Cmd',
          `the Cmd is not ["node","${entry.cmd}"] (deploy/images/image-entries.json)`,
        ),
      );
    const allowed = new Map([
      ...base.env.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
      ['NODE_ENV', 'production'],
      ...Object.entries(entry.env ?? {}),
    ]);
    for (const line of config.Env ?? []) {
      const eq = line.indexOf('=');
      const name = line.slice(0, eq);
      const value = line.slice(eq + 1);
      if (!allowed.has(name))
        out.push(
          violation(
            'env-name-not-allowed',
            `Config.Env.${name}`,
            "this variable is not on the role's allow-list",
          ),
        );
      else if (allowed.get(name) !== value)
        out.push(
          violation(
            'env-value-not-allowed',
            `Config.Env.${name}`,
            `the value (${String(value.length)} bytes) is not the one the allow-list names`,
          ),
        );
    }
  }
  for (const line of config.Env ?? []) {
    const eq = line.indexOf('=');
    const name = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (SECRET_ENV_NAME.test(name) && !ENV_POINTER.test(name))
      out.push(
        violation(
          'env-secret-name',
          `Config.Env.${name}`,
          'a secret-like environment variable is baked into the image',
        ),
      );
    if (SECRET_VALUE.test(value))
      out.push(
        violation(
          'env-secret-value',
          `Config.Env.${name}`,
          'the value has the shape of a credential (it is never printed)',
        ),
      );
    if (MODE_VALUE.test(value))
      out.push(
        violation(
          'env-mode-value',
          `Config.Env.${name}`,
          'the value names a rehearsal, replay or dev-test mode',
        ),
      );
  }
  for (const [name, value] of Object.entries(config.Labels ?? {})) {
    if (SECRET_ENV_NAME.test(name) && !/^org\.opencontainers\./.test(name))
      out.push(
        violation(
          'label-secret',
          `Config.Labels.${name}`,
          `a secret-like label (${String(value).length} bytes)`,
        ),
      );
  }
  return out;
}

/**
 * The entries an image is run with besides its `Cmd` (`oneShots` of its `image-entries.json` row, e.g. the restore replay of the core image): the founder's CLI starts them by path, so an image without
 * one fails here and not in the middle of a restore. `paths` = the files of the image's merged filesystem.
 */
export function checkOneShots({ entry, paths }) {
  const present = new Set([...paths].map((path) => path.replace(/^\.?\//, '')));
  return (entry?.oneShots ?? [])
    .filter((file) => !present.has(`app/${file}`))
    .map((file) =>
      violation('one-shot-missing', `app/${file}`, 'an entry the deployment runs in this image is not in it'),
    );
}

/**
 * The Caddy binary of the edge image must be byte-for-byte the pinned caddy image's: the label is hand-written, the hash is not. `actual` and `expected` are sha256 hex strings;
 * `actual` is `undefined` when the image has no `usr/bin/caddy` at all, which is a violation like any other (R1 HIGH-2a: it used to abort the check).
 */
export function checkCaddyBinary({ actual, expected }) {
  if (actual === undefined)
    return [violation('caddy-binary', 'usr/bin/caddy', 'usr/bin/caddy is not in the image')];
  return actual === expected
    ? []
    : [
        violation(
          'caddy-binary',
          'usr/bin/caddy',
          'the Caddy binary is not the one in the pinned caddy image',
        ),
      ];
}

/** Which entries the CLI must read into memory (everything else is checked by path only). */
export const needsContent = (path) =>
  norm(path) === WEB_BUILD_ID_PATH || (PASSWORD_SCANNED.test(norm(path)) && isFirstParty(norm(path)));

/**
 * The edge and web-ssr images must come from ONE web build: the edge serves the hashed `/_astro` files the SSR pages link to. Both the label (the caller's identity) and the content proof
 * (`app/web-build.id`, computed in the shared build stage) must be present and equal. `edge` and `ssr` are `{ label, id }` (each a string, or `undefined` when absent).
 */
export function checkWebBuildPair({ edge, ssr }) {
  const out = [];
  for (const [what, key] of [
    ['label', 'label'],
    ['content id', 'id'],
  ]) {
    const rule = key === 'label' ? 'web-build-pair-label' : 'web-build-pair-id';
    const path = key === 'label' ? `Config.Labels.${WEB_BUILD_LABEL}` : WEB_BUILD_ID_PATH;
    const a = edge[key];
    const b = ssr[key];
    if (a === undefined || a === '' || b === undefined || b === '')
      out.push(violation(rule, path, `the web-build ${what} is missing in the edge or the web-ssr image`));
    else if (a !== b)
      out.push(violation(rule, path, `the edge and web-ssr images carry different web-build ${what}s`));
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Layers. `docker export` is the MERGED filesystem: a key added by one instruction and deleted by a later one is not in it, but it is still in the earlier layer, which anyone holding the image can
// read. Each layer of the image (past the pinned base's own) is summarised on its own, and what an earlier layer holds of key material that a later layer removes or replaces is `layer-residue`.

const RESIDUE_CODE = 'IMAGE_KEY_MATERIAL';

/**
 * A file the key-material rows object to: by its path, or by its bytes when it is a first-party file the content rows read. `content` is `undefined` for a file that is not read.
 * The rows that count are those of the KEY-MATERIAL code: a pruned cache or a deleted build tool is not residue, a deleted key is.
 */
export function keyMaterialRules({ role, path, size, content }) {
  const sha256 = content === undefined ? undefined : createHash('sha256').update(content).digest('hex');
  return [
    ...checkPath(path, role),
    ...checkSize({ path, size }),
    ...(content === undefined ? [] : checkContent({ role, path, sha256, content })),
  ]
    .filter((v) => v.code === RESIDUE_CODE)
    .map((v) => v.rule);
}

/** One layer, as `checkLayerResidue` reads it. */
export function newLayerSummary() {
  return { files: new Map(), removed: [], opaque: [], findings: [] };
}

/**
 * Adds one tar entry of a layer. A whiteout (`dir/.wh.name`) removes `dir/name` (a file or a whole directory) from the layers below it; `dir/.wh..wh..opq` hides everything the layers below
 * hold in `dir`. Directories carry no bytes and are not recorded.
 */
export function addLayerEntry(summary, { role, path, type, size, content }) {
  const p = norm(path).replace(/\/$/, '');
  const slash = p.lastIndexOf('/');
  const dir = slash < 0 ? '' : p.slice(0, slash);
  const base = p.slice(slash + 1);
  if (base === '.wh..wh..opq') {
    summary.opaque.push(dir);
    return;
  }
  if (base.startsWith('.wh.')) {
    summary.removed.push(dir === '' ? base.slice(4) : `${dir}/${base.slice(4)}`);
    return;
  }
  if (type !== '0' && type !== '7') return;
  const sha256 = content === undefined ? undefined : createHash('sha256').update(content).digest('hex');
  summary.files.set(p, { size, sha256 });
  for (const rule of keyMaterialRules({ role, path: p, size, content }))
    summary.findings.push({ path: p, rule, size, sha256 });
}

/** How a later layer takes `finding` out of sight, or `undefined` when it does not. A file written again with the very same bytes is not residue (a `chown` does that). */
function removedBy(later, finding) {
  const { path } = finding;
  if (later.removed.some((r) => path === r || path.startsWith(`${r}/`))) return 'deleted';
  if (later.opaque.some((d) => d === '' || path.startsWith(`${d}/`))) return 'hidden by a replaced directory';
  const again = later.files.get(path);
  if (again !== undefined && (again.size !== finding.size || again.sha256 !== finding.sha256))
    return 'overwritten with other bytes';
  return undefined;
}

/**
 * `layers` are the summaries of the image's own layers in order (the base's are left out). A key-material finding of layer `i` that a later layer removes, hides or overwrites is a violation: the
 * layer still holds it. The detail names the rule and the two layers, never the bytes.
 */
export function checkLayerResidue({ layers }) {
  const out = [];
  layers.forEach((layer, i) => {
    for (const finding of layer.findings) {
      for (let j = i + 1; j < layers.length; j += 1) {
        const how = removedBy(layers[j], finding);
        if (how === undefined) continue;
        out.push(
          violation(
            'layer-residue',
            finding.path,
            `${finding.rule} in layer ${String(i + 1)}, ${how} by layer ${String(j + 1)}: layer ${String(i + 1)} still holds it`,
          ),
        );
        break;
      }
    }
  });
  return out;
}
