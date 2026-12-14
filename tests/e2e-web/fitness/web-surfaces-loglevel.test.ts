// ADR-S-T7-24 fallback exemption of scripts/fitness/web-surfaces.mjs: livekit-client's inlined `loglevel` persistence code
// (persist / read / clear) is allowed on apps/web-app only, in a chunk that also holds the LiveKit host, once per signature.
// Every control below is a snippet the gate must still refuse. Guardrail: ENG-T7 1.1 zero storage (G2/G5).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pendingMarkers, scan } from '../../../scripts/fitness/web-surfaces.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'web-fitness-loglevel-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => rmSync(join(scratch, 'apps'), { recursive: true, force: true }));

const put = (file: string, text: string): void => {
  mkdirSync(dirname(join(scratch, file)), { recursive: true });
  writeFileSync(join(scratch, file), text);
};
const rulesOf = (): string[] => scan(scratch).map((v) => `${v.rule}: ${v.file}`);

// the three signatures exactly as vanta's build probe printed them (identifier names are Vite's and may differ)
const PERSIST =
  'try{window.localStorage[f]=n;return}catch{}try{window.document.cookie=encodeURIComponent(f)+`=`+n+`;`}catch{}';
const READ =
  'try{e=window.localStorage[f]}catch{}if(typeof e===t)try{var n=window.document.cookie,r=encodeURIComponent(f),i=n.indexOf(r+`=`)';
const CLEAR =
  'try{window.localStorage.removeItem(f)}catch{}try{window.document.cookie=encodeURIComponent(f)+`=; expires=Thu,';
const HOST = '"wss://livekit.rtc.elevenlabs.io"';
// livekit-client's feature check (existence of the API only) and the ElevenLabs SDK's WebSocket-path libsamplerate fallback (the exact URL, version included)
const COOKIE_STORE_CHECK = 'return t===void 0?!!globalThis.cookieStore:t>0';
const LIBSAMPLERATE = [
  'https://cdn.',
  'jsdelivr.net/npm/@alexanderolsen/libsamplerate-js@2.1.2/dist/libsamplerate.worklet.js',
].join('');
const VOICE_CHUNK = `${HOST};${PERSIST};${READ};${CLEAR} 01 Jan 1970 00:00:00 UTC\`}catch{};${COOKIE_STORE_CHECK};"${LIBSAMPLERATE}"`;
const rename = (s: string): string => s.replaceAll(/\b[fnetri]\b/g, (m) => `$${m}${m}`);

describe('web-surfaces: livekit loglevel exemption (ADR-S-T7-24 fallback)', () => {
  it('passes the three signatures in the voice chunk of web-app, with any minified identifiers', () => {
    put('apps/web-app/dist/assets/voice-a1.js', VOICE_CHUNK);
    expect(rulesOf()).toEqual([]);
    put(
      'apps/web-app/dist/assets/voice-a2.js',
      `${HOST};${rename(PERSIST)};${rename(READ)};${rename(CLEAR)}`,
    );
    expect(rulesOf()).toEqual([]);
  });

  it('CONTROL: the same chunk on web-public or web-ops is refused', () => {
    put('apps/web-public/dist/client/_astro/voice.js', VOICE_CHUNK);
    put('apps/web-ops/dist/assets/voice.js', VOICE_CHUNK);
    expect(rulesOf().sort()).toEqual([
      'cdn: apps/web-ops/dist/assets/voice.js',
      'cdn: apps/web-public/dist/client/_astro/voice.js',
      'client-storage: apps/web-ops/dist/assets/voice.js',
      'client-storage: apps/web-public/dist/client/_astro/voice.js',
    ]);
  });

  it('CONTROL: the signatures in a web-app chunk without the LiveKit host are refused', () => {
    put('apps/web-app/dist/assets/other.js', `${PERSIST};${READ};${CLEAR}`);
    expect(rulesOf()).toEqual(['client-storage: apps/web-app/dist/assets/other.js']);
  });

  it.each([
    ['persist', PERSIST],
    ['read', READ],
    ['clear', CLEAR],
  ])('CONTROL: a second copy of the %s signature is refused', (_name, signature) => {
    put('apps/web-app/dist/assets/voice.js', `${VOICE_CHUNK};${signature}`);
    expect(rulesOf()).toEqual(['client-storage: apps/web-app/dist/assets/voice.js']);
  });

  it.each([
    ['a localStorage write', 'localStorage.setItem("k","v")'],
    ['a cookie write', 'document.cookie="a=b"'],
    ['an IndexedDB open', 'indexedDB.open("x")'],
  ])('CONTROL: %s next to the signatures is refused', (_name, extra) => {
    put('apps/web-app/dist/assets/voice.js', `${VOICE_CHUNK};${extra}`);
    expect(rulesOf()).toEqual(['client-storage: apps/web-app/dist/assets/voice.js']);
  });

  it('CONTROL: a near-miss (the persist body with another key store) is refused', () => {
    const drifted = PERSIST.replace('window.localStorage[f]=n', 'window.localStorage.setItem(f,n)');
    put('apps/web-app/dist/assets/voice.js', `${HOST};${drifted};${READ};${CLEAR}`);
    expect(rulesOf()).toEqual(['client-storage: apps/web-app/dist/assets/voice.js']);
  });

  it('CONTROL: only the signatures are exempt: a lone read signature leaves the others to be refused', () => {
    put('apps/web-app/dist/assets/voice.js', `${HOST};${PERSIST}`);
    expect(rulesOf()).toEqual([]);
    put('apps/web-app/dist/assets/voice2.js', `${HOST};try{window.localStorage[f]=n;return}catch{}`);
    expect(rulesOf()).toEqual(['client-storage: apps/web-app/dist/assets/voice2.js']);
  });
});
describe('web-surfaces: the cookieStore feature check and the libsamplerate URL (ADR-S-T7-24 fallback, extended)', () => {
  it('passes both in the voice chunk of web-app (the cookieStore check with any minified identifier)', () => {
    put('apps/web-app/dist/assets/voice.js', VOICE_CHUNK);
    put(
      'apps/web-app/dist/assets/voice-b.js',
      `${HOST};return q===void 0?!!globalThis.cookieStore:q>0;"${LIBSAMPLERATE}"`,
    );
    expect(rulesOf()).toEqual([]);
  });

  it.each([
    ['web-public', 'apps/web-public/dist/client/_astro/voice.js'],
    ['web-ops', 'apps/web-ops/dist/assets/voice.js'],
  ])('CONTROL: the same strings in %s are refused (storage and cdn)', (_name, file) => {
    put(file, `${HOST};${COOKIE_STORE_CHECK};"${LIBSAMPLERATE}"`);
    expect(rulesOf().sort()).toEqual([`cdn: ${file}`, `client-storage: ${file}`]);
  });

  it('CONTROL: without the LiveKit host in the chunk both are refused', () => {
    put('apps/web-app/dist/assets/other.js', `${COOKIE_STORE_CHECK};"${LIBSAMPLERATE}"`);
    expect(rulesOf().sort()).toEqual([
      'cdn: apps/web-app/dist/assets/other.js',
      'client-storage: apps/web-app/dist/assets/other.js',
    ]);
  });

  it('CONTROL: a second copy of either is refused', () => {
    put('apps/web-app/dist/assets/a.js', `${VOICE_CHUNK};${COOKIE_STORE_CHECK}`);
    put('apps/web-app/dist/assets/b.js', `${VOICE_CHUNK};"${LIBSAMPLERATE}"`);
    expect(rulesOf().sort()).toEqual([
      'cdn: apps/web-app/dist/assets/b.js',
      'client-storage: apps/web-app/dist/assets/a.js',
    ]);
  });

  it('CONTROL: any other CDN host or another libsamplerate version in the voice chunk is refused (an SDK bump fails until re-reviewed)', () => {
    put('apps/web-app/dist/assets/a.js', `${VOICE_CHUNK};"https://unpkg.com/x.js"`);
    put('apps/web-app/dist/assets/b.js', `${HOST};"${LIBSAMPLERATE.replace('2.1.2', '2.2.0')}"`);
    expect(rulesOf().sort()).toEqual([
      'cdn: apps/web-app/dist/assets/a.js',
      'cdn: apps/web-app/dist/assets/b.js',
    ]);
  });

  it('CONTROL: cookieStore.set / .get next to the feature check are refused', () => {
    put('apps/web-app/dist/assets/a.js', `${VOICE_CHUNK};cookieStore.set("a","b")`);
    put('apps/web-app/dist/assets/b.js', `${VOICE_CHUNK};globalThis.cookieStore.get("a")`);
    expect(rulesOf().sort()).toEqual([
      'client-storage: apps/web-app/dist/assets/a.js',
      'client-storage: apps/web-app/dist/assets/b.js',
    ]);
  });
});

describe('web-surfaces: voice-webrtc-only source rule (ADR-S-T7-24)', () => {
  const adapter = 'apps/web-app/src/adapters/prod/voice.ts';
  it('flags a voice adapter that does not select the WebRTC connection', () => {
    put(adapter, "const session = await Conversation.startSession({ connectionType: 'websocket' });\n");
    expect(rulesOf()).toEqual([`voice-webrtc-only: ${adapter}`]);
    put(
      adapter,
      "const session = await Conversation.startSession({ conversationToken, connectionType: 'webrtc' });\n",
    );
    expect(rulesOf()).toEqual([]);
  });
});

describe('web-surfaces: no import of livekit-client / loglevel in web-app; @elevenlabs only in the voice adapter (M-14)', () => {
  const src = 'apps/web-app/src/adapters/prod/x.ts';
  it.each([
    ['static import', "import { Room } from 'livekit-client';"],
    ['side-effect import', "import 'loglevel';"],
    ['export from', "export * from 'loglevel';"],
    ['dynamic import', "const m = await import('livekit-client');"],
    ['require', "const log = require('loglevel');"],
    ['subpath', "import log from 'loglevel/lib/loglevel';"],
    ['livekit subpath', "import { x } from 'livekit-client/e2ee-worker';"],
    ['double-quoted', 'import log from "loglevel";'],
    ['template literal', 'const m = await import(`loglevel`);'],
  ])('flags %s', (_name, line) => {
    put(src, `${line}\n`);
    expect(rulesOf()).toEqual([`livekit-setloglevel: ${src}`]);
  });

  it('flags @elevenlabs imports outside the voice adapter, passes them inside it, and passes unrelated packages and a similarly named one', () => {
    put('apps/web-app/src/screens/Intake.ts', "import { Conversation } from '@elevenlabs/client';\n");
    put(
      'apps/web-app/src/adapters/prod/voice.ts',
      "import { Conversation } from '@elevenlabs/client';\nconst c = { connectionType: 'webrtc' };\n",
    );
    put(
      'apps/web-app/src/other.ts',
      "import x from 'loglevel-plugin-prefix-not-ours-but-distinct-name';\nimport y from 'my-loglevel-shim';\n",
    );
    expect(rulesOf()).toEqual(['livekit-setloglevel: apps/web-app/src/screens/Intake.ts']);
  });

  it('does not flag prose that names the packages in a comment', () => {
    put(src, '// we never import livekit-client or loglevel here\nexport {};\n');
    expect(rulesOf()).toEqual([]);
  });
});

describe('web-surfaces: livekit-setloglevel source rule (ADR-S-T7-24)', () => {
  it('flags a call and an import of setLogLevel in web-app sources, not prose', () => {
    put('apps/web-app/src/adapters/prod/a.ts', "import { Room, setLogLevel } from 'livekit-client';\n");
    put('apps/web-app/src/adapters/prod/b.ts', 'setLogLevel("debug");\n');
    put(
      'apps/web-app/src/adapters/prod/c.ts',
      '// this module never imports or calls `setLogLevel`\nexport {};\n',
    );
    expect(rulesOf().sort()).toEqual([
      'livekit-setloglevel: apps/web-app/src/adapters/prod/a.ts',
      'livekit-setloglevel: apps/web-app/src/adapters/prod/b.ts',
    ]);
  });
});

describe('web-surfaces: release-pending markers in every minified form', () => {
  it('counts the attribute, the double-quoted, single-quoted and backtick-quoted island forms, in web-app as in web-public', () => {
    put('apps/web-public/dist/client/index.html', '<p data-copy-pending="hero-x">1</p>');
    put('apps/web-app/dist/assets/a.js', 'h("p",{"data-copy-pending":`web-app-a`})');
    put('apps/web-app/dist/assets/b.js', "h('p',{'data-legal-pending':'web-app-b'})");
    put('apps/web-ops/dist/assets/c.js', 'h("p",{"data-legal-pending":"ops-c"})');
    expect(pendingMarkers(scratch)).toEqual([
      'apps/web-app/dist/assets/a.js data-copy-pending=web-app-a',
      'apps/web-app/dist/assets/b.js data-legal-pending=web-app-b',
      'apps/web-ops/dist/assets/c.js data-legal-pending=ops-c',
      'apps/web-public/dist/client/index.html data-copy-pending=hero-x',
    ]);
  });

  it('CONTROL: a marker word with no value, or a value left open, counts nothing', () => {
    put('apps/web-app/dist/assets/a.js', 'const x = "data-copy-pending"; h("p",{"data-copy-pending":`open})');
    expect(pendingMarkers(scratch)).toEqual([]);
  });
});
