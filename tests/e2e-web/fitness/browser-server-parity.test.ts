// Parity of the browser twins of three server definitions (M-0.3). The web packages may not import backend code (ADR-S-T7-01), so each
// keeps its own copy; this test, outside both, proves the copies agree with the server's own implementation:
//   1. WYSIWYS: api-client `payloadSha256` (SubtleCrypto) == kernel `payloadSha256` (node:crypto) for arbitrary payloads (ADR-S-T7-14);
//   2. authority: telemetry-core refuses every name the ingest treats as server-authoritative (400 SERVER_AUTHORITY_CLAIMED otherwise);
//   3. routes: what telemetry-core sends normalises, on the server, to exactly what the raw path would have (no capability survives).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SERVER_EVENT_NAMES as INGEST_SERVER_NAMES } from '../../../apps/core/src/modules/tel/domain/rules.ts';
import {
  canonicalJson as browserCanonicalJson,
  payloadSha256 as browserPayloadSha256,
} from '../../../packages/api-client/src/wysiwys.ts';
import {
  canonicalJson as serverCanonicalJson,
  normalizeRoutePath,
  payloadSha256 as serverPayloadSha256,
} from '../../../packages/kernel/src/index.ts';
import {
  SERVER_EVENT_NAMES as CLIENT_BANNED_NAMES,
  scrubPath,
} from '../../../packages/telemetry-core/src/index.ts';

type Outcome = { readonly ok: string } | { readonly error: string };

const attempt = (f: () => string): Outcome => {
  try {
    return { ok: f() };
  } catch (error) {
    return { error: (error as Error).name };
  }
};

const payload = fc.oneof(
  fc.jsonValue(),
  fc.dictionary(
    fc.string({ unit: 'binary' }),
    fc.oneof(fc.string({ unit: 'binary' }), fc.double(), fc.integer()),
  ),
  fc.record({ amount_eur_cents: fc.integer(), at: fc.date({ noInvalidDate: true }), note: fc.string() }),
);

describe('WYSIWYS hash parity: browser twin == server (ADR-S-T7-14)', () => {
  it('produces the same canonical text and SHA-256, or refuses the same inputs', async () => {
    await fc.assert(
      fc.asyncProperty(payload, async (value) => {
        const server = attempt(() => serverCanonicalJson(value));
        expect(attempt(() => browserCanonicalJson(value))).toEqual(server);
        if ('ok' in server) expect(await browserPayloadSha256(value)).toBe(serverPayloadSha256(value));
      }),
      { numRuns: 400 },
    );
  });

  it('refuses the same non-JSON values (failing controls for the property above)', () => {
    for (const value of [{ a: undefined }, { a: Number.POSITIVE_INFINITY }, { a: new Map() }, 1n])
      expect(attempt(() => browserCanonicalJson(value))).toEqual(attempt(() => serverCanonicalJson(value)));
  });
});

describe('client event authority parity', () => {
  it('telemetry-core refuses every name the ingest reserves for the server', () => {
    expect(INGEST_SERVER_NAMES.size).toBeGreaterThan(0);
    for (const name of INGEST_SERVER_NAMES) expect(CLIENT_BANNED_NAMES as readonly string[]).toContain(name);
  });
});

describe('route scrub parity (dual-layer normaliser, docs/12 SEC-06.2)', () => {
  it.each([
    '/p/9f8e7d6c5b4a39281706f5e4d3c2b1a0',
    '/p/9f8e7d6c5b4a39281706f5e4d3c2b1a0/receipt?x=1',
    '/az/app/applications/7d0c4f0e-2b6a-4c1e-9a43-1f8f3c2b9d10/vault#t=upload-token',
    '/auth/callback?code=abc&state=def',
    '/en/orders/123456/receipt',
    '/magic/eyJhbGciOiJIUzI1NiJ9.e30.sig',
    '/ru/wiki/politecnico-di-milano/computer-science',
    '/',
  ])('server(normalise(client(%s))) == server(normalise(raw))', (raw) => {
    const sent = scrubPath(raw);
    expect(normalizeRoutePath(sent)).toBe(normalizeRoutePath(raw));
    expect(sent).not.toMatch(/[?#]|9f8e7d6c|7d0c4f0e|eyJ/);
  });
});
