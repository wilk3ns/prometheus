// T7 R4c M-24 fitness: the one origin the student app may PUT documents to (web-app `VITE_VAULT_UPLOAD_ORIGIN`) and the app. CSP's blob
// entry are the same value, and a deployable build accepts it only over https. The CSP is the browser's pin; the client check is the app's.
import { describe, expect, it } from 'vitest';
import { cspFor } from '../../../deploy/edge/matrix.mjs';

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
