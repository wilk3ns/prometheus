// `pnpm tokens:check` (ADR-S-T7-05): the brand files vendored into packages/ui-tokens/src/vendor/ are byte-identical to the vault pin.
//   1. always: each file's sha256 equals the pinned digest below (runs anywhere, CI included);
//   2. when PROMETHEUS_VAULT_DIR names a vault checkout: each file equals `git show <pin>:<vault path>` byte for byte, which also proves
//      the pinned digests themselves were taken from the pinned commit. Without a vault, step 2 is reported as SKIPPED, never as passed.
// Re-vendoring means: copy from the vault at a new pin, update VAULT_PIN, the digests and BRAND_VAULT_PIN in packages/ui-tokens.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = join(ROOT, 'packages/ui-tokens/src/vendor');

export const VAULT_PIN = '48798e0';

/** vendored file (relative to VENDOR) -> [vault path, sha256] */
export const PINNED = {
  'tokens.css': ['brand/tokens.css', '88e684dfeabf5f800d666cc132e5c7177cfc7d15569e1ae7683247c92bf00877'],
  'tokens.json': ['brand/tokens.json', '6d15b46a8f3ae20e8e0bfc20d72b386681cc3ca03d9f74ba9b62da7d59fa5c1f'],
  'logos/prometheus-wordmark-light.svg': [
    'brand/logos/prometheus-wordmark-light.svg',
    '93cf2f1fc2ba74879178b905a5b5d1afa7547035a4ab551c1392b5e0b0e8f045',
  ],
  'logos/prometheus-wordmark-dark.svg': [
    'brand/logos/prometheus-wordmark-dark.svg',
    '2485f0a9cfa54dcc5a3ea2a577cb73a4e941a4e3e489a0210fd68e657720382c',
  ],
  'logos/prometheus-favicon.svg': [
    'brand/logos/prometheus-favicon.svg',
    '0c1a3001f98a9ccda7264c87342ffcc97fc08696e2c8012d2c7ae0374ab978d3',
  ],
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * @param {{ vendorDir?: string, vaultDir?: string | null, log?: (line: string) => void }} [options] `vaultDir` defaults to
 *   PROMETHEUS_VAULT_DIR; `null` skips the vault comparison explicitly.
 * @returns {string[]} the failures (empty = pass)
 */
export function checkTokens({
  vendorDir = VENDOR,
  vaultDir = process.env['PROMETHEUS_VAULT_DIR'] || null,
  log = console.log,
} = {}) {
  const failures = [];
  for (const [file, [vaultPath, digest]] of Object.entries(PINNED)) {
    const path = join(vendorDir, file);
    if (!existsSync(path)) {
      failures.push(`${file}: missing from ${vendorDir}`);
      continue;
    }
    const bytes = readFileSync(path);
    if (sha256(bytes) !== digest) failures.push(`${file}: sha256 ${sha256(bytes)} != pinned ${digest}`);
    if (vaultDir) {
      const vault = execFileSync('git', ['-C', vaultDir, 'show', `${VAULT_PIN}:${vaultPath}`], {
        maxBuffer: 1 << 24,
      });
      if (!vault.equals(bytes)) failures.push(`${file}: differs from vault ${VAULT_PIN}:${vaultPath}`);
    }
  }
  log(
    vaultDir
      ? `tokens:check: ${Object.keys(PINNED).length} brand files vs pinned sha256 and vault ${VAULT_PIN}`
      : `tokens:check: ${Object.keys(PINNED).length} brand files vs pinned sha256; vault comparison SKIPPED (PROMETHEUS_VAULT_DIR unset)`,
  );
  return failures;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1])) {
  const failures = checkTokens();
  if (failures.length > 0) {
    console.error(`tokens:check FAILED (ADR-S-T7-05):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log('tokens:check: byte-identical');
}
