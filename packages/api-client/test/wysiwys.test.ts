import { describe, expect, it } from 'vitest';
import { CanonicalJsonError, canonicalJson, deepFreeze, payloadSha256 } from '../src/index.js';

// Produced by the SERVER's definition (packages/kernel `canonicalJson` + `payloadSha256`) for the same inputs on 2026-12-13; the browser twin
// must reproduce every byte. tests/e2e-web/fitness/wysiwys-parity.test.ts re-derives equality against the kernel for random payloads.
const VECTORS: readonly { name: string; value: () => unknown; canonical: string; sha256: string }[] = [
  {
    name: 'a REFUND_APPROVE-shaped payload',
    value: () => ({
      request_id: '7d0c4f0e-2b6a-4c1e-9a43-1f8f3c2b9d10',
      amount_eur_cents: 15000,
      group_key: 'ord_123',
      reason_code: 'SERVICE_NOT_DELIVERED',
    }),
    canonical:
      '{"amount_eur_cents":15000,"group_key":"ord_123","reason_code":"SERVICE_NOT_DELIVERED","request_id":"7d0c4f0e-2b6a-4c1e-9a43-1f8f3c2b9d10"}',
    sha256: '926b61a841a246d9d3ea51d2ffd79679543bc24e0b01d78cba72b2744806fda6',
  },
  {
    name: 'Azerbaijani, Cyrillic, astral characters, escapes and UTF-16 key order',
    value: () => ({
      name: 'Ləman Əliyeva — Şəki',
      ru: 'Привет, мир',
      emoji: '\u{1F525}',
      esc: 'a"b\\c\n\u0001',
      astral_key: { '\u{1F600}': 1, z: 2, é: 3, e: 4, Ａ: 5 },
    }),
    canonical:
      '{"astral_key":{"e":4,"z":2,"é":3,"\u{1F600}":1,"Ａ":5},"emoji":"\u{1F525}","esc":"a\\"b\\\\c\\n\\u0001","name":"Ləman Əliyeva — Şəki","ru":"Привет, мир"}',
    sha256: '7dbffb2387325f05093c8d5d49c1e57383ff52f863017927d118148c086fc95c',
  },
  {
    name: 'number forms',
    value: () => ({ a: 0, b: -0, c: 1e21, d: 1.5e-7, e: 0.1, f: -123456789.125, g: 9007199254740991 }),
    canonical: '{"a":0,"b":0,"c":1e+21,"d":1.5e-7,"e":0.1,"f":-123456789.125,"g":9007199254740991}',
    sha256: 'cff4f04c8d96d256e4b2ec8e588370ca1ce9610099c6683bda74397205d1d9dd',
  },
  {
    name: 'arrays, empty containers and a Date',
    value: () => ({
      list: [3, 'x', null, true, false, { b: 1, a: [] }],
      empty: {},
      date: new Date('2026-12-13T10:20:30.000Z'),
    }),
    canonical: '{"date":"2026-12-13T10:20:30.000Z","empty":{},"list":[3,"x",null,true,false,{"a":[],"b":1}]}',
    sha256: '5994982434d7bcdba4816c2f969f29741ec5b4a20651aec193908333fde9b943',
  },
  {
    name: 'a bare string',
    value: () => 'plain',
    canonical: '"plain"',
    sha256: '945603a8f587786b463c3f94fce115c0fae88fac2728cc96ddf5981cf7f61741',
  },
  {
    name: 'null',
    value: () => null,
    canonical: 'null',
    sha256: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
  },
];

describe('WYSIWYS canonical JSON + SHA-256 (ADR-S-T7-14)', () => {
  it.each(VECTORS)('matches the server for $name', async ({ value, canonical, sha256 }) => {
    expect(canonicalJson(value())).toBe(canonical);
    await expect(payloadSha256(value())).resolves.toBe(sha256);
  });

  it('hashes the frozen displayed object identically (freezing changes nothing it serialises)', async () => {
    const shown = deepFreeze(VECTORS[0]?.value() as Record<string, unknown>);
    expect(Object.isFrozen(shown)).toBe(true);
    await expect(payloadSha256(shown)).resolves.toBe(VECTORS[0]?.sha256);
    expect(() => {
      (shown as Record<string, unknown>)['amount_eur_cents'] = 1;
    }).toThrow(TypeError);
  });

  it('freezes the children of an already-frozen parent (MED-4: no frozen-parent short-circuit)', () => {
    const nested = { amount_eur_cents: 9900, lines: [{ sku: 'a' }] };
    const shown = deepFreeze(Object.freeze({ order: nested }));
    expect(Object.isFrozen(nested)).toBe(true);
    expect(Object.isFrozen(nested.lines[0])).toBe(true);
    expect(() => {
      (shown.order as { amount_eur_cents: number }).amount_eur_cents = 1;
    }).toThrow(TypeError);
  });

  it('failing control: Object.freeze alone leaves a nested object and a Date mutable', () => {
    const nested = { amount_eur_cents: 9900 };
    Object.freeze({ order: nested });
    nested.amount_eur_cents = 1;
    expect(nested.amount_eur_cents).toBe(1);
    const date = Object.freeze(new Date('2026-12-13T10:20:30.000Z'));
    date.setTime(0);
    expect(date.getTime()).toBe(0);
  });

  it.each([
    ['a Date', { due: new Date('2026-12-13T10:20:30.000Z') }],
    ['a Date under a frozen parent', Object.freeze({ order: { due: new Date(0) } })],
    ['a Map', { a: new Map() }],
    ['a typed array', { a: new Uint8Array(1) }],
  ])('deepFreeze refuses %s in a displayed payload (MED-4)', (_, value) => {
    expect(() => deepFreeze(value)).toThrow(CanonicalJsonError);
  });

  it('deepFreeze handles shared and cyclic references without looping', () => {
    const shared = { x: 1 };
    const cyclic: Record<string, unknown> = { a: shared, b: shared };
    cyclic['self'] = cyclic;
    deepFreeze(cyclic);
    expect(Object.isFrozen(shared)).toBe(true);
  });

  it.each([
    ['an undefined member', { a: undefined }],
    ['a non-finite number', { a: Number.NaN }],
    ['a bigint', { a: 1n }],
    ['a function', { a: () => 1 }],
    ['a class instance', { a: new Map() }],
  ])('refuses %s instead of dropping it (a hash over a lossy form would sign something else)', (_, value) => {
    expect(() => canonicalJson(value)).toThrow(CanonicalJsonError);
  });

  it('refuses hostile nesting with a typed error', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 70; i += 1) deep = [deep];
    expect(() => canonicalJson(deep)).toThrow(CanonicalJsonError);
  });
});
