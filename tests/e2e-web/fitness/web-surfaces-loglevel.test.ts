// ADR-S-T7-24 fallback exemption of scripts/fitness/web-surfaces.mjs: livekit-client's inlined `loglevel` persistence code
// (persist / read / clear) is allowed on apps/web-app only, in a chunk that also holds the LiveKit host, once per signature.
// Every control below is a snippet the gate must still refuse. Guardrail: ENG-T7 1.1 zero storage (G2/G5).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { scan } from '../../../scripts/fitness/web-surfaces.mjs';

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
const VOICE_CHUNK = `${HOST};${PERSIST};${READ};${CLEAR} 01 Jan 1970 00:00:00 UTC\`}catch{}`;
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
