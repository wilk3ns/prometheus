import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudflareTurnstile } from '../cloudflare/index.js';

/** [T3-G3][LOW-1] Turnstile siteverify: success AND the expected action AND one of our hostnames. */
describe('[T3-G3][LOW-1] Cloudflare Turnstile verification', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const reply = (body: unknown) =>
    vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status: 200 })));
  const check = { token: 't', remoteIp: '10.0.0.1', action: 'signin' };
  const turnstile = new CloudflareTurnstile('secret', ['prometheusedu.eu']);

  it('passes only a confirmed token for the same action on an expected hostname', async () => {
    vi.stubGlobal('fetch', reply({ success: true, action: 'signin', hostname: 'prometheusedu.eu' }));
    expect(await turnstile.verify(check)).toBe(true);
  });

  it('refuses a missing / foreign action, a foreign hostname, a failed check and network errors', async () => {
    for (const body of [
      { success: true, hostname: 'prometheusedu.eu' },
      { success: true, action: 'intake_session', hostname: 'prometheusedu.eu' },
      { success: true, action: 'signin', hostname: 'evil.example' },
      { success: true, action: 'signin' },
      { success: false, action: 'signin', hostname: 'prometheusedu.eu' },
    ]) {
      vi.stubGlobal('fetch', reply(body));
      expect(await turnstile.verify(check), JSON.stringify(body)).toBe(false);
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('down'))),
    );
    expect(await turnstile.verify(check)).toBe(false);
  });
});
