// T7 R4c M-24 fitness: the one origin the student app may PUT documents to (web-app `VITE_VAULT_UPLOAD_ORIGIN`) and the app. CSP's blob
// entry are the same value, and a deployable build accepts it only over https. The CSP is the browser's pin; the client check is the app's.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { cspFor, hostOf, LOCAL_BLOB_ORIGIN } from '../../../deploy/edge/matrix.mjs';

const connectSrc = (csp: string): string[] =>
  (csp.split('; ').find((d) => d.startsWith('connect-src ')) ?? '').split(' ').slice(1);

describe('upload origin: client pin = app. CSP blob entry (R4c M-24)', () => {
  it('the prod app. connect-src carries exactly the configured blob origin, which the prod client accepts', async () => {
    const { uploadOriginOf } = await import('../../../apps/web-app/src/upload-origin.ts');
    const blob = 'https://vault-blob.example.eu';
    const csp = cspFor('app', 'prod', {
      blobOrigin: blob,
      voiceRegion: 'EU',
    });
    expect(connectSrc(csp)).toContain(blob);
    expect(uploadOriginOf(blob, 'prod')).toBe(blob);
    // failing controls: a deployable build never pins a plain-http or path-carrying origin, and no origin means no upload at all
    expect(uploadOriginOf('http://vault-blob.example.eu', 'prod')).toBeNull();
    expect(uploadOriginOf(`${blob}/bucket`, 'prod')).toBeNull();
    expect(uploadOriginOf(undefined, 'prod')).toBeNull();
    // no wildcard source in the app. connect-src that would let a PUT reach another host
    expect(connectSrc(csp).filter((s) => s === 'https:' || s === '*' || s.includes('*'))).toEqual([]);
  });
});

describe('local blob origin: the local app. CSP and MinIO CORS agree, and prod never carries them (T7 M-Q C)', () => {
  const hashes = { 'script-src': [], 'style-src': [] };
  const blob = 'https://vault-blob.example.eu';

  it('the local app. connect-src carries the MinIO origin, and no other local origin or prod profile does', () => {
    expect(LOCAL_BLOB_ORIGIN).toBe('http://localhost:9000');
    expect(connectSrc(cspFor('app', 'local', { hashes }))).toEqual(["'self'", LOCAL_BLOB_ORIGIN]);
    for (const origin of ['public', 'pay', 'ops'] as const)
      expect(connectSrc(cspFor(origin, 'local', { hashes })), origin).toEqual(["'self'"]);
    // failing control: prod's blob origin is the render option alone; the local one never leaks into a prod policy
    const prod = connectSrc(cspFor('app', 'prod', { blobOrigin: blob, voiceRegion: 'EU', hashes }));
    expect(prod).toContain(blob);
    expect(prod).not.toContain(LOCAL_BLOB_ORIGIN);
    expect(prod.filter((s) => s.startsWith('http://'))).toEqual([]);
    expect(cspFor('app', 'prod', { blobOrigin: blob, voiceRegion: 'EU', hashes })).not.toContain('localhost');
  });

  it('MinIO answers CORS for exactly the local app. origin (host and the edge port of the compose file), nothing wider', () => {
    const compose = readFileSync(new URL('../../../deploy/compose/compose.yaml', import.meta.url), 'utf8');
    const line = /^\s*MINIO_API_CORS_ALLOW_ORIGIN:\s*(\S+)\s*$/m.exec(compose);
    expect(line?.[1]).toBe(`http://${hostOf('app', 'local')}:\${EDGE_PORT:-7080}`);
    expect(line?.[1]).not.toMatch(/\*|https?:\/\/localhost/);
    // the port the CSP names is the one the compose file publishes for MinIO
    expect(compose).toContain("'127.0.0.1:${MINIO_PORT:-9000}:9000'");
  });
});
