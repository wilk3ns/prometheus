import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { ClientAddressGate } from '../src/http/client-address.js';
import { installCommonHttp } from '../src/http/common.js';
import type { AppEnv } from '../src/http/context.js';

const ipSeenBy = async (
  header: string | undefined,
  headers: Record<string, string>,
): Promise<string | undefined> => {
  const app = new Hono<AppEnv>();
  installCommonHttp(
    app,
    new ClientAddressGate(
      header === undefined ? { source: 'socket' } : { source: 'header', header, required: false },
      () => undefined,
    ),
  );
  app.get('/ip', (c) => c.json({ ip: c.get('clientIp') ?? null }));
  const res = await app.fetch(new Request('http://core.test/ip', { headers }));
  return ((await res.json()) as { ip: string | null }).ip ?? undefined;
};

/**
 * [T6 M-C2a][reviewer M-C1 C1 M-3][guardrails: audit ip_hmac, rate limits keyed by address] behind a trusted proxy only the RIGHTMOST entry of the client
 * address header was written by infrastructure we trust; the leftmost is whatever the client sent. A spoofed `X-Forwarded-For: <victim>` must not become the
 * address the rate limiter and the audit log see.
 */
describe('[T6-M-C2a][M-3] the client address is the RIGHTMOST entry of the trusted header', () => {
  it('a spoofed leftmost entry is ignored; a single-valued header reads the same', async () => {
    expect(await ipSeenBy('x-forwarded-for', { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' })).toBe(
      '203.0.113.9',
    );
    expect(
      await ipSeenBy('x-forwarded-for', { 'x-forwarded-for': '198.51.100.1,203.0.113.9 ,  192.0.2.77' }),
    ).toBe('192.0.2.77');
    expect(await ipSeenBy('x-azure-clientip', { 'x-azure-clientip': '192.0.2.5' })).toBe('192.0.2.5');
  });
  it('CONTROL: a missing header is no address (never the spoofable one), and an empty entry is no address', async () => {
    expect(await ipSeenBy('x-forwarded-for', {})).toBeUndefined();
    expect(await ipSeenBy('x-forwarded-for', { 'x-forwarded-for': '198.51.100.1, ' })).toBeUndefined();
  });
});
