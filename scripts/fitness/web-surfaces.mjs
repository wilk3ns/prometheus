// T7 web-surface fitness (wired into `pnpm lint`). Scans the frontend sources and whatever production build output exists:
//   third-party-font  fonts.googleapis.com / fonts.gstatic.com anywhere (ADR-S-T7-06, ENG-T7 1.1: self-hosted fonts only)
//   cdn               a public JS/CSS CDN host anywhere (no CDN assets; vendor origins live only in the edge CSP matrix)
//   astro-style       a <style> block in an .astro file (ADR-S-T7-05: CSS Modules only; Astro would inline it)
//   astro-is-inline   `is:inline` in an .astro file (skips bundling, so the script/style escapes the CSP hash gate, ADR-S-T7-09)
//   local-in-prod     a local adapter or the dev API in a production build (ADR-S-T7-12)
//   probe-in-prod     the P-2 probe route in the production web-public build (it belongs in dist-probe/ only)
//   client-storage    a client storage API in a production build (ENG-T7 1.1 items 2 and 4, G2/G5): Web Storage, IndexedDB, CookieStore,
//                     WebSQL, service workers, the Cache API, navigator.storage or document.cookie, from our code or any dependency.
//                     The one exemption is TanStack router-core's module-level `try { return sessionStorage } catch {}` probe on
//                     app./ops. (a read that only feeds scroll restoration, which both routers keep off), at most once per chunk;
//                     never on pay./apex. The runtime proof that scroll restoration stays off is the P-1 failing control.
//                     The second exemption (ADR-S-T7-24 fallback) is the three persistence functions (persist / read / clear) of the
//                     `loglevel` copy livekit-client inlines: apps/web-app only, only in a chunk that also holds the LiveKit host,
//                     each signature at most once. The signatures are loglevel's persist / read / clear and livekit's cookieStore feature check (existence only).
//                     The third exemption is prose: the privacy notice (legal/03 §2, verbatim) says these APIs are never used and names
//                     two of them. Only on the three privacy pages, only as a rendered code span, each name at most once.
//                     The CDN rule has the one matching exemption: the ElevenLabs SDK's libsamplerate fallback URL (exact, with its version), same conditions.
//                     The runtime proof that nothing is stored is the voice runtime guard.
//   livekit-setloglevel  a call to `setLogLevel`, ANY import of livekit-client or loglevel (incl. subpaths, static or dynamic) in apps/web-app/src, or an import of @elevenlabs/* outside
//                        adapters/prod/voice.ts (ADR-S-T7-24: the inlined loglevel persists through setLogLevel, setLogExtension, getLogger().setLevel, enableAll, disableAll)
//   voice-webrtc-only    apps/web-app/src/adapters/prod/voice.ts passes `connectionType: 'webrtc'` (ADR-S-T7-24: the WebSocket path carries a jsdelivr fallback)
//   sourcemap-in-prod a source map (or a sourceMappingURL to one) in a deployable build: maps never sit in a served root
//   release-pending   (release mode only: `--release` or RELEASE_GATE=1) a release-pending marker in a deployable build:
//                     `data-legal-pending` (legal text not issued yet) or `data-copy-pending` (landing copy the owning team must
//                     replace: refund promises vs FO-T6-1, sample testimonials; R3b M-2). Normal lint lists them, a release refuses them.
//   vendor-profile    the e2e guard's `vendorProfile` option outside support/guard.ts, support/vendor-profile.ts and specs/stripe/**
//                     (ADR-S-T7-21 (b): the Stripe cookie/request exemptions exist only in the env-gated Stripe spec)
//
//   node scripts/fitness/web-surfaces.mjs [root] [--release]      root defaults to the repository root
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_DIRS = [
  'apps/web-public/src',
  'apps/web-app/src',
  'apps/web-ops/src',
  'apps/web-app/index.html',
  'apps/web-ops/index.html',
  'packages/ui-tokens/src',
  'packages/telemetry-core/src',
  'packages/feedback-whisper/src',
  'packages/api-client/src',
  'packages/runtime-config/src',
];
/** production build output only (dist-probe/ is a probe build and never deployed) */
const DIST_DIRS = ['apps/web-public/dist/client', 'apps/web-app/dist', 'apps/web-ops/dist'];
const SCANNED = /\.(?:[cm]?[jt]sx?|astro|css|html|map)$/;
/** the browser test harness: where the guard's vendor profile may (and may not) be named */
const E2E_DIRS = ['tests/e2e-web/specs', 'tests/e2e-web/support'];
const E2E_CONFIGS = /^tests\/e2e-web\/playwright[^/]*\.ts$/;
const VENDOR_PROFILE = /\bvendorProfile\b/;
const VENDOR_PROFILE_ALLOWED =
  /^tests\/e2e-web\/(?:support\/guard\.ts|support\/vendor-profile\.ts|specs\/stripe\/)/;

const THIRD_PARTY_FONT = new RegExp(['fonts[.]google', 'apis[.]com|fonts[.]gstatic[.]com'].join(''), 'i');
const CDN =
  /(?:cdn[.]jsdelivr[.]net|unpkg[.]com|cdnjs[.]cloudflare[.]com|esm[.]sh|cdn[.]skypack[.]dev|ga[.]jspm[.]io)/i;
const LOCAL_IN_PROD = /adapters[/\\]local[/\\]|[/]api[/]v1[/]dev[/]/;
const PROBE = /__probes/;
const CLIENT_STORAGE =
  /\b(?:localStorage|sessionStorage|indexedDB|cookieStore|openDatabase|serviceWorker)\b|\bdocument\s*\.\s*cookie\b|\bcaches\s*\.\s*(?:open|keys|match|has|delete)\b|\.\s*storage\s*\.\s*(?:getDirectory|persist|estimate)\b/;
/** TanStack router-core's guarded sessionStorage probe (scroll-restoration.ts), exactly as Vite minifies it; app./ops. only. */
const TANSTACK_SCROLL_PROBE =
  /function [\w$]+\(\)\{try\{return sessionStorage\}catch\{return\}\}var [\w$]+=`tsr-scroll-restoration-v1_3`/g;
/**
 * ADR-S-T7-24 fallback: the persistence functions of the `loglevel` copy that livekit-client inlines (the build probe
 * showed no alias can remove them), as Vite minifies them: identifiers vary, the shape does not. The LiveKit host marks
 * the voice chunk; the signatures are persist / read / clear of the level key. Each at most once, apps/web-app only.
 */
const LIVEKIT_HOST = 'livekit.rtc.elevenlabs.io';
const ID = String.raw`[\w$]+`;
const VOICE_STORAGE_SIGNATURES = [
  // livekit-client's feature check: only tests that the cookieStore API EXISTS (never reads or writes a cookie)
  new RegExp(String.raw`return ${ID}===void 0\?!!globalThis\.cookieStore:${ID}>0`, 'g'),
  // persist: localStorage assignment, session-cookie fallback
  new RegExp(
    String.raw`try\{window\.localStorage\[${ID}\]=${ID};return\}catch\{\}try\{window\.document\.cookie=encodeURIComponent\(${ID}\)\+\`=\`\+${ID}\+\`;\`\}catch\{\}`,
    'g',
  ),
  // read: localStorage read, cookie lookup fallback
  new RegExp(
    String.raw`try\{${ID}=window\.localStorage\[${ID}\]\}catch\{\}if\(typeof ${ID}===${ID}\)try\{var ${ID}=window\.document\.cookie,${ID}=encodeURIComponent\(${ID}\),${ID}=${ID}\.indexOf\(${ID}\+\`=\`\)`,
    'g',
  ),
  // clear: localStorage removal, cookie expiry
  new RegExp(
    String.raw`try\{window\.localStorage\.removeItem\(${ID}\)\}catch\{\}try\{window\.document\.cookie=encodeURIComponent\(${ID}\)\+\`=; expires=Thu,`,
    'g',
  ),
];

/** The privacy notice's own sentence about client storage, as the page renders its code spans (never a script). */
const PRIVACY_PAGE = /^apps\/web-public\/dist\/client\/(?:az|ru|en)\/privacy\/index\.html$/;
const PRIVACY_STORAGE_NAMES = ['localStorage', 'sessionStorage'].map(
  (api) => `<span data-mono>${api}</span>`,
);

/** @returns {{ text: string, ok: boolean }} `text` without the allowed vendor storage code; `ok` false when an exemption was used more than once */
function stripAllowedStorage(file, text) {
  const spa = file.startsWith('apps/web-app/') || file.startsWith('apps/web-ops/');
  let out = text;
  let ok = true;
  if (spa) {
    // NIT-B: the exemption strips at most ONE probe per chunk; a second copy is not the router-core module any more
    if ((text.match(TANSTACK_SCROLL_PROBE) ?? []).length > 1) ok = false;
    out = out.replace(TANSTACK_SCROLL_PROBE, '');
  }
  if (PRIVACY_PAGE.test(file))
    for (const name of PRIVACY_STORAGE_NAMES) {
      if (out.split(name).length > 2) ok = false;
      out = out.replaceAll(name, '');
    }
  if (file.startsWith('apps/web-app/') && text.includes(LIVEKIT_HOST)) {
    for (const signature of VOICE_STORAGE_SIGNATURES) {
      if ((text.match(signature) ?? []).length > 1) ok = false;
      out = out.replace(signature, '');
    }
  }
  return { text: out, ok };
}

/** ADR-S-T7-24: `setLogLevel` is the one path that makes livekit's inlined loglevel WRITE `loglevel:*`; no source calls or imports it. */
const LIVEKIT_SETLOGLEVEL = /\bsetLogLevel\s*\(|\bimport\b[^;]*\bsetLogLevel\b/;
/**
 * Every way to pull a module in: `import x from 'm'`, `import 'm'`, `export * from 'm'`, `import('m')`, `require('m')` (single or double quotes, backticks without a placeholder). The three
 * logging / voice transports are named by package and by any subpath of it. `setLogLevel`, `setLogExtension`, `getLogger().setLevel`, `enableAll` and `disableAll` all persist through the exempted
 * loglevel code, so the app never imports livekit-client or loglevel at all; the ElevenLabs SDK is imported by the voice adapter only.
 */
const importOf = (pkg) =>
  new RegExp(
    String.raw`(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)[\x27"\`]${pkg}(?:/[^\x27"\`]*)?[\x27"\`]`,
  );
/** Block and line comments removed (a URL's `//` after a quote or colon is kept): prose naming a package is not an import. */
const withoutComments = (text) =>
  text.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
const LOGGING_IMPORT = importOf('(?:livekit-client|loglevel)');
const ELEVENLABS_IMPORT = importOf('@elevenlabs/[a-z-]+');
/**
 * ADR-S-T7-24 fallback (second extension): the ElevenLabs SDK's libsamplerate fallback URL, used only on its WebSocket path. Our adapter forces
 * WebRTC (a source rule below pins that) and the app. CSP has no jsdelivr origin, so it can never load. The exact URL incl. its version: an SDK
 * bump changes it and fails the gate until re-reviewed. Same conditions as the storage signatures: web-app only, voice chunk only, once.
 */
const LIBSAMPLERATE_URL =
  'https://cdn.jsdelivr.net/npm/@alexanderolsen/libsamplerate-js@2.1.2/dist/libsamplerate.worklet.js';

/** @returns {{ text: string, ok: boolean }} */
function stripAllowedCdn(file, text) {
  if (!file.startsWith('apps/web-app/') || !text.includes(LIVEKIT_HOST)) return { text, ok: true };
  return { text: text.replaceAll(LIBSAMPLERATE_URL, ''), ok: text.split(LIBSAMPLERATE_URL).length - 1 <= 1 };
}

/** ADR-S-T7-24: the voice adapter must select the WebRTC connection (the WebSocket path is where the libsamplerate fallback lives). */
const VOICE_ADAPTER = 'apps/web-app/src/adapters/prod/voice.ts';
const WEBRTC_CONNECTION = /connectionType\s*:\s*['"]webrtc['"]/;

const SOURCEMAP = /\.map$|sourceMappingURL=/;
/** the release-pending markers (R3b M-2): an attribute in built HTML (`data-x-pending="id"`) or in a built island (`"data-x-pending":"id"`, the value in double quotes, single quotes or backticks as the minifier chose) */
const PENDING_MARKER = /\bdata-(legal|copy)-pending["']?\s*[=:]\s*(["'`])([^"'`]*)\2/g;

/** @returns {string[]} posix paths (relative to root) of every scannable file under `entries` */
function listFiles(root, entries) {
  const out = [];
  const walk = (full) => {
    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full)) if (name !== 'node_modules') walk(join(full, name));
    } else if (SCANNED.test(full)) out.push(relative(root, full).split(sep).join('/'));
  };
  for (const entry of entries) if (existsSync(join(root, entry))) walk(join(root, entry));
  return out;
}

/** @returns {string[]} every release-pending marker in the deployable builds, as `<file> data-<kind>-pending=<id>`, sorted */
export function pendingMarkers(root) {
  const found = new Set();
  for (const file of listFiles(root, DIST_DIRS))
    if (/\.(html|js)$/.test(file))
      for (const m of readFileSync(join(root, file), 'utf8').matchAll(PENDING_MARKER))
        found.add(`${file} data-${m[1]}-pending=${m[3]}`);
  return [...found].sort();
}

/** @param {string} root @param {{ release?: boolean }} [options] @returns {{ file: string, rule: string }[]} */
export function scan(root, options = {}) {
  const violations = [];
  const flag = (file, rule) => violations.push({ file, rule });
  const flagOnce = (file, rule) => {
    if (!violations.some((v) => v.file === file && v.rule === rule)) flag(file, rule);
  };
  for (const file of listFiles(root, SOURCE_DIRS)) {
    const text = readFileSync(join(root, file), 'utf8');
    if (THIRD_PARTY_FONT.test(text)) flag(file, 'third-party-font');
    if (CDN.test(text)) flag(file, 'cdn');
    if (LIVEKIT_SETLOGLEVEL.test(text)) flagOnce(file, 'livekit-setloglevel');
    if (file.startsWith('apps/web-app/src/')) {
      const code = withoutComments(text);
      if (LOGGING_IMPORT.test(code)) flagOnce(file, 'livekit-setloglevel');
      if (file !== VOICE_ADAPTER && ELEVENLABS_IMPORT.test(code)) flagOnce(file, 'livekit-setloglevel');
    }
    if (file === VOICE_ADAPTER && !WEBRTC_CONNECTION.test(text)) flag(file, 'voice-webrtc-only');
    if (file.endsWith('.astro')) {
      if (/<style[\s>]/i.test(text)) flag(file, 'astro-style');
      if (/\bis:inline\b/.test(text)) flag(file, 'astro-is-inline');
    }
  }
  const configs = existsSync(join(root, 'tests/e2e-web'))
    ? readdirSync(join(root, 'tests/e2e-web'))
        .map((name) => `tests/e2e-web/${name}`)
        .filter((file) => E2E_CONFIGS.test(file))
    : [];
  for (const file of [...listFiles(root, E2E_DIRS), ...configs]) {
    if (!VENDOR_PROFILE_ALLOWED.test(file) && VENDOR_PROFILE.test(readFileSync(join(root, file), 'utf8')))
      flag(file, 'vendor-profile');
  }
  for (const file of listFiles(root, DIST_DIRS)) {
    const text = readFileSync(join(root, file), 'utf8');
    if (THIRD_PARTY_FONT.test(text)) flag(file, 'third-party-font');
    const cdn = stripAllowedCdn(file, text);
    if (!cdn.ok || CDN.test(cdn.text)) flag(file, 'cdn');
    if (LOCAL_IN_PROD.test(text)) flag(file, 'local-in-prod');
    if (file.startsWith('apps/web-public/') && PROBE.test(text)) flag(file, 'probe-in-prod');
    if (SOURCEMAP.test(file) || SOURCEMAP.test(text)) flag(file, 'sourcemap-in-prod');
    if (!file.endsWith('.map')) {
      const stripped = stripAllowedStorage(file, text);
      if (!stripped.ok || CLIENT_STORAGE.test(stripped.text)) flag(file, 'client-storage');
    }
  }
  if (options.release === true)
    for (const marker of pendingMarkers(root)) flag(marker.split(' ')[0] ?? marker, 'release-pending');
  return violations;
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] && join(process.argv[1]) === here) {
  const args = process.argv.slice(2);
  const release = args.includes('--release') || process.env.RELEASE_GATE === '1';
  const root = args.find((a) => !a.startsWith('--')) ?? join(dirname(here), '../..');
  const violations = scan(root, { release });
  if (violations.length > 0) {
    console.error('web-surfaces fitness FAILED:');
    for (const { file, rule } of violations) console.error(`  ${rule}: ${file}`);
    process.exit(1);
  }
  console.log('web-surfaces fitness: 0 violations');
  const pending = pendingMarkers(root);
  // outside a release the markers are listed, so nobody forgets what the release gate will refuse
  if (!release && pending.length > 0)
    console.log(`release-pending markers (a release refuses them): ${String(pending.length)}`);
}
