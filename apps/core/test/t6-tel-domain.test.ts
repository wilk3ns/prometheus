import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  TelemetryBatch,
  TELEMETRY_MAX_EVENTS,
  TELEMETRY_MAX_PROPS,
  TELEMETRY_MAX_PROPS_BYTES,
} from '@prometheus/contracts';
import type { CachePort, RateLimitPort, StreamEntry, StreamPort } from '@prometheus/infra-ports';
import { fixedClock, type IdGen, type Uuid } from '@prometheus/kernel';
import {
  SERVER_EVENT_NAMES,
  TELEMETRY_STREAM,
  DRAIN_LAG_ALERT_MS,
  MAX_RECORD_JSON_CHARS,
  TelemetryDrain,
  TelemetryRejectedError,
  TelemetryService,
  TelemetryUpkeep,
  assertClientAuthority,
  assertZeroPiiOrSecrets,
  clampOccurredAt,
  parseTelemetryRecord,
  telemetryRoutes,
  recordOf,
  utcDayStart,
  type TelemetryMaintenance,
  type TelemetryServiceDeps,
  type TelemetryRecord,
  type TelemetrySink,
} from '../src/modules/tel/index.js';

const NOW = new Date('2027-01-10T10:00:00Z');
const SESSION = '0190a4f2-7b3c-7cde-8f12-0123456789ab';
const APPLICANT = '0190a4f2-7b3c-7cde-8f12-0123456789cd';
const LINK_EXPIRES = new Date(NOW.getTime() + 48 * 3_600_000);
const EV = (n: number) => `0190a4f2-7b3c-7cde-8f12-${String(n).padStart(12, '0')}`;

const batch = (over: Record<string, unknown> = {}, event: Record<string, unknown> = {}) =>
  TelemetryBatch.parse({
    session_id: SESSION,
    events: [
      {
        event_id: EV(1),
        name: 'page_view',
        path: '/wiki/programs/polimi-cs',
        props: { step: 'landing', n: 3, ok: true },
        ...event,
      },
    ],
    ...over,
  });

/** [T6-M-B2][ENG-T6 5.2 tel][guardrails: analytics zero-PII, consent] */
describe('[T6-M-B2-C1][reviewer M-3, architect L-8] props are capped at 16 keys and 1 KB (so the database CHECK is unreachable)', () => {
  const withProps = (props: Record<string, string | number | boolean>) =>
    TelemetryBatch.safeParse({
      session_id: SESSION,
      events: [{ event_id: EV(1), name: 'page_view', props }],
    });
  const keys = (n: number, value: string | number | boolean = 'v') =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${String(i).padStart(2, '0')}`, value]));

  it('16 keys pass, 17 keys and 300 keys are refused', () => {
    expect(TELEMETRY_MAX_PROPS).toBe(16);
    expect(withProps(keys(16)).success).toBe(true);
    expect(withProps(keys(17)).success).toBe(false);
    expect(withProps(keys(300)).success).toBe(false);
  });

  it('serialised props past 1 KB are refused; a full set of short enums is well under it', () => {
    expect(TELEMETRY_MAX_PROPS_BYTES).toBe(1024);
    const long = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [
        `${'k'.repeat(29)}${String(i).padStart(2, '0')}`,
        'v'.repeat(47),
      ]),
    );
    expect(Buffer.byteLength(JSON.stringify(long))).toBeGreaterThan(1024);
    expect(withProps(long).success).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(keys(16, 'a_short_enum')))).toBeLessThan(1024);
    expect(withProps(keys(16, 'a_short_enum')).success).toBe(true);
  });
});

describe('[T6-M-B2] telemetry wire contract', () => {
  it('flat enum properties only: free text, nesting, long strings and keystroke-like keys fail to parse', () => {
    for (const props of [
      { note: 'hello world' },
      { note: { nested: 'x' } },
      { note: 'a'.repeat(60) },
      { Key: 'x' },
      { value: ['a'] },
    ])
      expect(
        TelemetryBatch.safeParse({
          session_id: SESSION,
          events: [{ event_id: EV(1), name: 'page_view', props }],
        }).success,
      ).toBe(false);
  });

  it('0 events and more than 20 events fail to parse; an unknown field fails (no DOM replay, no keystrokes)', () => {
    expect(TelemetryBatch.safeParse({ session_id: SESSION, events: [] }).success).toBe(false);
    const many = Array.from({ length: TELEMETRY_MAX_EVENTS + 1 }, (_, i) => ({
      event_id: EV(i + 1),
      name: 'page_view',
    }));
    expect(TelemetryBatch.safeParse({ session_id: SESSION, events: many }).success).toBe(false);
    expect(TelemetryBatch.safeParse({ session_id: SESSION, events: many.slice(0, 20) }).success).toBe(true);
    expect(
      TelemetryBatch.safeParse({
        session_id: SESSION,
        events: [{ event_id: EV(1), name: 'page_view', dom: '<html>' }],
      }).success,
    ).toBe(false);
  });
});

describe('[T6-M-C1][reviewer N-1] a percent-encoded telemetry path', () => {
  it.each(['/x/4111%201111%201111%201111', '/search/passport%20A12345678', '/x/john%2540example.com'])(
    '%s is refused like its decoded form',
    (path) => {
      expect(() => assertZeroPiiOrSecrets(batch({}, { path }))).toThrow(TelemetryRejectedError);
      expect(() => assertZeroPiiOrSecrets(batch({ landing_path: path }))).toThrow(TelemetryRejectedError);
    },
  );

  it('a triple-encoded path is stored as NULL, never as text', () => {
    const b = batch({ landing_path: '/x/a%252540b.co' }, { path: '/x/a%252540b.co' });
    const r = recordOf(b, b.events[0]!, {
      now: NOW,
      applicantId: null,
      isParentSession: false,
      countryIso2: 'AZ',
    });
    expect(r.session.landingPathNorm).toBeNull();
    expect(r.event.pathNorm).toBeNull();
  });
});

describe('[T6-M-B2] assertZeroPiiOrSecrets / authority', () => {
  it('a clean batch passes', () => {
    expect(() => assertZeroPiiOrSecrets(batch())).not.toThrow();
  });

  it.each([
    ['a phone number in a value', { props: { ref: '994501234567' } }],
    ['an opaque token in a value', { props: { id: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4' } }],
  ])('%s is refused', (_name, event) => {
    expect(() => assertZeroPiiOrSecrets(batch({}, event))).toThrow(TelemetryRejectedError);
  });

  it('values the wire contract would already refuse are refused by the assertion too (defence in depth: the gate does not rely on the parser)', () => {
    const raw = (props: Record<string, string>) =>
      ({
        session_id: SESSION,
        events: [{ event_id: EV(1), name: 'page_view', props }],
      }) as unknown as TelemetryBatch;
    for (const props of [
      { t: 'eyjhbgcioijfuzi1nij9.eyjzdwiioiixmjmifq.c2lnbmf0dxjl' },
      { who: 'a@b.example' },
      { card: '4111 1111 1111 1111' },
      { note: 'my password is hunter2hunter2' },
    ])
      expect(() => assertZeroPiiOrSecrets(raw(props)), JSON.stringify(props)).toThrow(TelemetryRejectedError);
  });

  it('PII in utm / referrer fields is refused', () => {
    expect(() => assertZeroPiiOrSecrets(batch({ utm_campaign: '994501234567' }))).toThrow(
      TelemetryRejectedError,
    );
  });

  it('a pay link or a numeric id in a PATH is redacted by the normaliser, not refused; an e-mail in a path is refused', () => {
    expect(() => assertZeroPiiOrSecrets(batch({}, { path: '/p/Zm9vYmFyYmF6cXV4YWJj' }))).not.toThrow();
    expect(() => assertZeroPiiOrSecrets(batch({}, { path: '/checkout/4111111111111111' }))).not.toThrow();
    expect(() => assertZeroPiiOrSecrets(batch({}, { path: '/u/a@b.example/profile' }))).toThrow(
      TelemetryRejectedError,
    );
  });

  it('a client that claims SERVER_AUTHORITATIVE, or sends a server-only name, is refused', () => {
    expect(() => assertClientAuthority(batch({}, { authority: 'SERVER_AUTHORITATIVE' }))).toThrow(
      TelemetryRejectedError,
    );
    for (const name of SERVER_EVENT_NAMES)
      expect(() => assertClientAuthority(batch({}, { name }))).toThrow(TelemetryRejectedError);
    expect(() => assertClientAuthority(batch({}, { authority: 'CLIENT' }))).not.toThrow();
  });
});

describe('[T6-M-B2] records', () => {
  it('normalises paths (/p/[REDACTED], ids), stamps CLIENT, clamps a client clock, one session row per UTC day', () => {
    const r = recordOf(
      batch(
        { landing_path: '/p/Zm9vYmFyYmF6cXV4YWJj?x=1' },
        { path: '/orders/0190a4f2-7b3c-7cde-8f12-0123456789ab' },
      ),
      batch().events[0]!,
      {
        now: NOW,
        applicantId: null,
        isParentSession: false,
        countryIso2: 'AZ',
      },
    );
    expect(r.session.landingPathNorm).toBe('/p/[REDACTED]');
    expect(r.session.startedAt).toBe('2027-01-10T00:00:00.000Z');
    expect(r.event.authority).toBe('CLIENT');
    expect(r.event.pathNorm).toBe('/wiki/programs/polimi-cs');
  });
  it('clampOccurredAt: a missing, malformed or far-off client time is the server time', () => {
    expect(clampOccurredAt(undefined, NOW)).toEqual(NOW);
    expect(clampOccurredAt('2020-01-01T00:00:00Z', NOW)).toEqual(NOW);
    expect(clampOccurredAt('2027-01-10T09:00:00Z', NOW).toISOString()).toBe('2027-01-10T09:00:00.000Z');
    expect(utcDayStart(new Date('2027-01-10T23:59:59Z')).toISOString()).toBe('2027-01-10T00:00:00.000Z');
  });
});

class MemoryStream implements StreamPort {
  entries: StreamEntry[] = [];
  private n = 0;
  append(_s: string, fields: Readonly<Record<string, string>>, max: number) {
    this.entries.push({ id: `${++this.n}-0`, fields });
    while (this.entries.length > max) this.entries.shift();
    return Promise.resolve(`${this.n}-0`);
  }
  readOldest(_s: string, count: number) {
    return Promise.resolve(this.entries.slice(0, count));
  }
  remove(_s: string, ids: readonly string[]) {
    this.entries = this.entries.filter((e) => !ids.includes(e.id));
    return Promise.resolve();
  }
  length() {
    return Promise.resolve(this.entries.length);
  }
  close() {
    return Promise.resolve();
  }
}

class MemoryCache implements CachePort {
  m = new Map<string, string>();
  ttls = new Map<string, number>();
  get(k: string) {
    return Promise.resolve(this.m.get(k));
  }
  set(k: string, v: string, ttlSeconds?: number) {
    this.m.set(k, v);
    if (ttlSeconds !== undefined) this.ttls.set(k, ttlSeconds);
    return Promise.resolve();
  }
  delete(k: string) {
    this.m.delete(k);
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}

const allowAll: RateLimitPort = {
  hit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
  peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
  startCooldown: () => Promise.resolve(true),
  cooldownActive: () => Promise.resolve(false),
  endCooldown: () => Promise.resolve(),
  close: () => Promise.resolve(),
};

function harness(over: { optedOut?: boolean; orderOpen?: boolean; limited?: boolean } = {}) {
  const stream = new MemoryStream();
  const nonces = new MemoryCache();
  const calls: string[] = [];
  // the live link of the order: a regenerated link (or a payment, or an expiry) changes it
  const state = {
    open: over.orderOpen ?? true,
    liveLinkId: 'link-1' as string | undefined,
    linkExpiresAt: LINK_EXPIRES,
  };
  const maintenance: TelemetryMaintenance = {
    ensureMonthlyPartitions: (n) => (calls.push(`partitions:${n}`), Promise.resolve(1)),
    dropExpiredPartitions: () => (calls.push('drop'), Promise.resolve(2)),
    refreshObservatoryViews: () => (calls.push('refresh'), Promise.resolve()),
    stitchSession: (s, a) => (calls.push(`stitch:${s}:${a}`), Promise.resolve(1)),
  };
  let n = 100;
  const ids: IdGen = { next: () => EV(++n) as Uuid };
  const deps: TelemetryServiceDeps = {
    stream,
    nonces,
    optOut: { isOptedOut: () => Promise.resolve(over.optedOut ?? false) },
    parents: {
      resolve: (t) =>
        Promise.resolve(
          t === 'parent-link-token-1234'
            ? {
                orderId: 'order-1',
                linkId: state.liveLinkId ?? 'link-1',
                linkExpiresAt: state.linkExpiresAt,
                open: state.open,
              }
            : undefined,
        ),
      isLive: (orderId, linkId) =>
        Promise.resolve(state.open && orderId === 'order-1' && linkId === state.liveLinkId),
    },
    maintenance,
    rateLimit:
      over.limited === true
        ? { ...allowAll, hit: () => Promise.resolve({ allowed: false, retryAfterSeconds: 9 }) }
        : allowAll,
    ids,
    clock: fixedClock(NOW),
    log: () => undefined,
  };
  const svc = new TelemetryService(deps);
  const ctx = {
    applicantId: undefined,
    parentNonce: undefined,
    countryIso2: 'AZ',
    globalPrivacyControl: false,
    ip: '1.1.1.1',
  };
  return { svc, deps, stream, nonces, calls, state, maintenance, ctx };
}

describe('[T6-M-B2] TelemetryService (in memory)', () => {
  it('accepts a clean batch onto the stream, one entry per event, never an applicant for an anonymous visitor', async () => {
    const { svc, stream, ctx } = harness();
    await svc.ingest(
      batch({
        events: [
          { event_id: EV(1), name: 'page_view' },
          { event_id: EV(2), name: 'cta_click' },
        ],
      }),
      ctx,
    );
    expect(stream.entries).toHaveLength(2);
    const rec = JSON.parse(stream.entries[0]?.fields['p'] ?? '') as TelemetryRecord;
    expect(rec.event.applicantId).toBeNull();
    expect(rec.event.authority).toBe('CLIENT');
  });

  it('refuses (400, nothing queued) a batch with PII or a client-claimed server authority', async () => {
    const { svc, stream, ctx } = harness();
    await expect(svc.ingest(batch({}, { authority: 'SERVER_AUTHORITATIVE' }), ctx)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(svc.ingest(batch({}, { props: { ref: '994501234567' } }), ctx)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(stream.entries).toHaveLength(0);
  });

  it('drops silently (and identically) for an opted-out applicant and for a Global Privacy Control signal; an authenticated applicant is attributed', async () => {
    const out = harness({ optedOut: true });
    await out.svc.ingest(batch(), { ...out.ctx, applicantId: APPLICANT });
    expect(out.stream.entries).toHaveLength(0);
    const gpc = harness();
    await gpc.svc.ingest(batch(), { ...gpc.ctx, globalPrivacyControl: true });
    expect(gpc.stream.entries).toHaveLength(0);
    const ok = harness();
    await ok.svc.ingest(batch(), { ...ok.ctx, applicantId: APPLICANT });
    expect((JSON.parse(ok.stream.entries[0]?.fields['p'] ?? '') as TelemetryRecord).event.applicantId).toBe(
      APPLICANT,
    );
  });

  it('answers 429 when the per-IP limit is hit', async () => {
    const limited = harness({ limited: true });
    await expect(limited.svc.ingest(batch(), limited.ctx)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('PTN: a live nonce marks the session as a parent session; an unknown, malformed or expired nonce is the same silence; PAID kills it', async () => {
    const h = harness();
    const ptn = await h.svc.mintParentNonce('1.1.1.1', 'parent-link-token-1234');
    expect(ptn).toMatch(/^[A-Za-z0-9_-]{32}$/);
    await h.svc.ingest(batch(), { ...h.ctx, parentNonce: ptn, applicantId: APPLICANT });
    const rec = JSON.parse(h.stream.entries[0]?.fields['p'] ?? '') as TelemetryRecord;
    expect(rec.session.isParentSession).toBe(true);
    expect(rec.event.applicantId).toBeNull();
    for (const bad of ['unknown-nonce-unknown-nonce-1234', 'short'])
      await h.svc.ingest(batch(), { ...h.ctx, parentNonce: bad });
    expect(h.stream.entries).toHaveLength(1);
    h.state.open = false; // PAID: the order no longer waits for the parent
    await h.svc.ingest(batch(), { ...h.ctx, parentNonce: ptn });
    expect(h.stream.entries).toHaveLength(1);
    expect(h.nonces.m.size).toBe(0);
    await expect(h.svc.mintParentNonce('1.1.1.1', 'parent-link-token-1234')).rejects.toMatchObject({
      code: 'LINK_GONE',
    });
    await expect(h.svc.mintParentNonce('1.1.1.1', 'nope-nope-nope-nope-1')).rejects.toMatchObject({
      code: 'LINK_GONE',
    });
  });

  it('[architect M-2] a nonce is bound to ONE link: a regenerated link (order still PENDING_PARENT, new live link) kills the old nonce, the new link buys a new one', async () => {
    const h = harness();
    const old = await h.svc.mintParentNonce('1.1.1.1', 'parent-link-token-1234');
    expect(JSON.parse(h.nonces.m.get(`ptn:${old}`) ?? '')).toEqual({ orderId: 'order-1', linkId: 'link-1' });
    await h.svc.ingest(batch(), { ...h.ctx, parentNonce: old });
    expect(h.stream.entries).toHaveLength(1);
    h.state.liveLinkId = 'link-2'; // the student regenerated the link: link-1 is REVOKED, the order is still PENDING_PARENT
    await h.svc.ingest(batch(), { ...h.ctx, parentNonce: old });
    expect(h.stream.entries).toHaveLength(1);
    expect(h.nonces.m.has(`ptn:${old}`)).toBe(false);
    const fresh = await h.svc.mintParentNonce('1.1.1.1', 'parent-link-token-1234');
    expect(JSON.parse(h.nonces.m.get(`ptn:${fresh}`) ?? '')).toEqual({
      orderId: 'order-1',
      linkId: 'link-2',
    });
    await h.svc.ingest(batch(), { ...h.ctx, parentNonce: fresh });
    expect(h.stream.entries).toHaveLength(2);
    // there is no second, per-order key any more
    expect([...h.nonces.m.keys()].filter((k) => k.startsWith('ptn:order:'))).toEqual([]);
  });

  it('[architect M-2] the nonce lives min(24 h, the link expiry): a short link caps it, an expired link buys none', async () => {
    const long = harness();
    const a = await long.svc.mintParentNonce('1.1.1.1', 'parent-link-token-1234');
    expect(long.nonces.ttls.get(`ptn:${a}`)).toBe(24 * 3_600);
    const short = harness();
    short.state.linkExpiresAt = new Date(NOW.getTime() + 90 * 60_000);
    const b = await short.svc.mintParentNonce('1.1.1.1', 'parent-link-token-1234');
    expect(short.nonces.ttls.get(`ptn:${b}`)).toBe(90 * 60);
    const gone = harness();
    gone.state.linkExpiresAt = new Date(NOW.getTime() - 1000);
    await expect(gone.svc.mintParentNonce('1.1.1.1', 'parent-link-token-1234')).rejects.toMatchObject({
      code: 'LINK_GONE',
    });
  });

  it('[architect M-2] a stored binding that is not {orderId, linkId} (an old-format value) is dead, and is removed', async () => {
    const h = harness();
    const nonce = 'A'.repeat(32);
    h.nonces.m.set(`ptn:${nonce}`, 'order-1');
    await h.svc.ingest(batch(), { ...h.ctx, parentNonce: nonce });
    expect(h.stream.entries).toHaveLength(0);
    expect(h.nonces.m.size).toBe(0);
  });

  it('[reviewer M-5] a Global Privacy Control request records no SERVER event either; a request without it does', async () => {
    const h = harness();
    await h.svc.emitServerEvent(
      APPLICANT,
      'counselor_turn',
      { result: 'passed' },
      { globalPrivacyControl: true },
    );
    expect(h.stream.entries).toHaveLength(0);
    await h.svc.emitServerEvent(
      APPLICANT,
      'counselor_turn',
      { result: 'passed' },
      { globalPrivacyControl: false },
    );
    await h.svc.emitServerEvent(APPLICANT, 'counselor_turn', { result: 'passed' });
    expect(h.stream.entries).toHaveLength(2);
  });

  it('server events: closed names, SERVER_AUTHORITATIVE, enums only, none for an opted-out applicant', async () => {
    const h = harness();
    await h.svc.emitServerEvent(APPLICANT, 'counselor_turn', { result: 'passed', channel: 'web' });
    await h.svc.emitServerEvent(APPLICANT, 'not_a_server_event', { x: 'y' });
    expect(h.stream.entries).toHaveLength(1);
    const rec = JSON.parse(h.stream.entries[0]?.fields['p'] ?? '') as TelemetryRecord;
    expect(rec.event).toMatchObject({
      authority: 'SERVER_AUTHORITATIVE',
      name: 'counselor_turn',
      applicantId: APPLICANT,
      props: { result: 'passed', channel: 'web' },
    });
    const out = harness({ optedOut: true });
    await out.svc.emitServerEvent(APPLICANT, 'counselor_turn', { result: 'passed' });
    expect(out.stream.entries).toHaveLength(0);
  });
});

const ALIVE = new Set([APPLICANT]);

function drainOf(
  stream: StreamPort,
  sink: TelemetrySink,
  over: {
    alive?: ReadonlySet<string>;
    rateLimit?: RateLimitPort;
    log?: (event: Record<string, unknown>) => void;
  } = {},
): TelemetryDrain {
  return new TelemetryDrain({
    stream,
    sink,
    applicants: {
      existing: (ids) => Promise.resolve(new Set(ids.filter((i) => (over.alive ?? ALIVE).has(i)))),
    },
    rateLimit: over.rateLimit ?? allowAll,
    now: () => NOW,
    log: over.log ?? (() => undefined),
  });
}

describe('[T6-M-B2] drain and upkeep', () => {
  const rec = (n: number): TelemetryRecord =>
    recordOf(batch(), batch().events[0]!, {
      now: NOW,
      applicantId: null,
      isParentSession: false,
      countryIso2: null,
    }) && {
      ...recordOf(
        batch(),
        { ...batch().events[0]!, event_id: EV(n) },
        { now: NOW, applicantId: null, isParentSession: false, countryIso2: null },
      ),
    };

  it('writes then removes; a failing sink leaves every entry for the next pass (at-least-once); an unparseable entry is dropped, not blocking', async () => {
    const stream = new MemoryStream();
    for (const n of [1, 2, 3]) await stream.append(TELEMETRY_STREAM, { p: JSON.stringify(rec(n)) }, 50_000);
    await stream.append(TELEMETRY_STREAM, { p: '{not json' }, 50_000);
    const written: TelemetryRecord[] = [];
    let fail = true;
    const sink: TelemetrySink = {
      write: (records) => {
        if (fail) return Promise.reject(new Error('db down'));
        written.push(...records);
        return Promise.resolve({ rejected: 0 });
      },
    };
    const drain = drainOf(stream, sink);
    await expect(drain.drainOnce()).rejects.toThrow('db down');
    expect(stream.entries).toHaveLength(4);
    fail = false;
    expect(await drain.drainOnce()).toEqual({ written: 3, dropped: 1 });
    expect(stream.entries).toHaveLength(0);
    expect(written.map((r) => r.event.eventId)).toEqual([EV(1), EV(2), EV(3)]);
  });

  it('[architect L-4] a stream entry is validated, not cast: a bad uuid, an extra key, a runaway entry and a props object past the caps are dropped and counted, and never reach the sink', async () => {
    const good = rec(1);
    const entries: string[] = [
      JSON.stringify(good),
      JSON.stringify({ ...good, event: { ...good.event, eventId: 'not-a-uuid' } }),
      JSON.stringify({ ...good, extra: true }),
      JSON.stringify({
        ...good,
        event: {
          ...good.event,
          props: { ...Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v'])) },
        },
      }),
      JSON.stringify({ ...good, event: { ...good.event, authority: 'ROOT' } }),
      JSON.stringify({ ...good, session: { ...good.session, applicantId: 'someone' } }),
      `{"p":"${'x'.repeat(MAX_RECORD_JSON_CHARS)}"}`,
      '[]',
      'null',
    ];
    const stream = new MemoryStream();
    for (const e of entries) await stream.append(TELEMETRY_STREAM, { p: e }, 50_000);
    const seen: TelemetryRecord[] = [];
    const drain = drainOf(stream, {
      write: (records) => {
        seen.push(...records);
        return Promise.resolve({ rejected: 0 });
      },
    });
    expect(await drain.drainOnce()).toEqual({ written: 1, dropped: entries.length - 1 });
    expect(seen.map((r) => r.event.eventId)).toEqual([EV(1)]);
    expect(stream.entries).toHaveLength(0);
  });

  it('parseTelemetryRecord accepts what recordOf and the server events produce', () => {
    expect(parseTelemetryRecord(JSON.stringify(rec(7)))?.event.eventId).toBe(EV(7));
    expect(parseTelemetryRecord(undefined)).toBeUndefined();
    expect(parseTelemetryRecord('')).toBeUndefined();
  });

  it('[reviewer N-6] the drain holds a stream entry to the 1 KB props cap of the wire contract (a record from another replica or an older build)', () => {
    const base = rec(8);
    const wide = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`k${i}_${'a'.repeat(20)}`, 'x'.repeat(48)]),
    );
    expect(JSON.stringify(wide).length).toBeGreaterThan(TELEMETRY_MAX_PROPS_BYTES);
    expect(
      parseTelemetryRecord(JSON.stringify({ ...base, event: { ...base.event, props: wide } })),
    ).toBeUndefined();
    const ok = { k0: 'x'.repeat(48) };
    expect(
      parseTelemetryRecord(JSON.stringify({ ...base, event: { ...base.event, props: ok } }))?.event.props,
    ).toEqual(ok);
  });

  it('[reviewer N-6] a stuck drain raises the lag P2 once per 5 minutes, not on every 3 s tick', async () => {
    const claimed = new Set<string>();
    const rateLimit: RateLimitPort = {
      ...allowAll,
      startCooldown: (k) =>
        Promise.resolve(k === 'telemetry:drain' || (!claimed.has(k) && (claimed.add(k), true))),
    };
    const logged: Array<Record<string, unknown>> = [];
    const stuck = new MemoryStream();
    stuck.entries.push({
      id: `${NOW.getTime() - DRAIN_LAG_ALERT_MS - 5_000}-0`,
      fields: { p: '{not json' },
    });
    const sink: TelemetrySink = { write: () => Promise.reject(new Error('sink down')) };
    const drain = drainOf(stuck, sink, { rateLimit, log: (e) => logged.push(e) });
    for (let tick = 0; tick < 5; tick += 1) {
      stuck.entries.push({
        id: `${NOW.getTime() - DRAIN_LAG_ALERT_MS - 5_000 + tick}-${tick + 1}`,
        fields: { p: '{not json' },
      });
      await drain.drainOnce();
    }
    expect(logged.filter((e) => e['event'] === 'TELEMETRY_DRAIN_LAG')).toHaveLength(1);
  });

  it('[reviewer M-2, U-2] an entry of an ERASED applicant is dropped at the drain (the account was deleted while it waited); anonymous entries and live applicants are written', async () => {
    const ghost = '0190a4f2-7b3c-7cde-8f12-00000000dead';
    const named = (
      eventId: string,
      applicantId: string | null,
      sessionApplicant: string | null,
    ): TelemetryRecord => {
      const base = rec(Number(eventId.slice(-3)));
      return {
        session: { ...base.session, applicantId: sessionApplicant },
        event: { ...base.event, eventId, applicantId },
      };
    };
    const stream = new MemoryStream();
    const all = [
      named(EV(11), null, null),
      named(EV(12), APPLICANT, APPLICANT),
      named(EV(13), ghost, ghost),
      named(EV(14), ghost, null),
      named(EV(15), null, ghost),
    ];
    for (const r of all) await stream.append(TELEMETRY_STREAM, { p: JSON.stringify(r) }, 50_000);
    const written: string[] = [];
    const drain = drainOf(stream, {
      write: (records) => {
        written.push(...records.map((r) => r.event.eventId));
        return Promise.resolve({ rejected: 0 });
      },
    });
    expect(await drain.drainOnce()).toEqual({ written: 2, dropped: 3 });
    expect(written).toEqual([EV(11), EV(12)]);
    expect(stream.entries).toHaveLength(0);
  });

  it('[reviewer M-2] a stream whose oldest entry is older than 60 s raises ONE P2 (the drain is behind or stopped); a fresh stream raises none', async () => {
    const logged: Array<Record<string, unknown>> = [];
    const stale = new MemoryStream();
    stale.entries.push({
      id: `${NOW.getTime() - DRAIN_LAG_ALERT_MS - 5_000}-0`,
      fields: { p: JSON.stringify(rec(1)) },
    });
    await drainOf(
      stale,
      { write: () => Promise.resolve({ rejected: 0 }) },
      { log: (e) => logged.push(e) },
    ).drainOnce();
    expect(logged.filter((e) => e['event'] === 'TELEMETRY_DRAIN_LAG')).toEqual([
      { event: 'TELEMETRY_DRAIN_LAG', severity: 'P2', oldestEntryAgeSeconds: 65 },
    ]);
    const fresh = new MemoryStream();
    fresh.entries.push({ id: `${NOW.getTime() - 2_000}-0`, fields: { p: JSON.stringify(rec(2)) } });
    const quiet: Array<Record<string, unknown>> = [];
    await drainOf(
      fresh,
      { write: () => Promise.resolve({ rejected: 0 }) },
      { log: (e) => quiet.push(e) },
    ).drainOnce();
    expect(quiet.filter((e) => e['event'] === 'TELEMETRY_DRAIN_LAG')).toEqual([]);
  });

  it('MAXLEN: the oldest entries are dropped beyond the cap; a second replica holding the drain claim does nothing', async () => {
    const stream = new MemoryStream();
    for (let i = 0; i < 12; i += 1) await stream.append(TELEMETRY_STREAM, { p: String(i) }, 10);
    expect(stream.entries).toHaveLength(10);
    const busy = drainOf(
      stream,
      { write: () => Promise.resolve({ rejected: 0 }) },
      {
        rateLimit: { ...allowAll, startCooldown: () => Promise.resolve(false) },
      },
    );
    expect(await busy.drainOnce()).toEqual({ written: 0, dropped: 0 });
    expect(stream.entries).toHaveLength(10);
  });

  it('upkeep: partitions ahead, purge and refresh each claim their own cluster-wide cooldown', async () => {
    const h = harness();
    const claimed = new Set<string>();
    const upkeep = new TelemetryUpkeep({
      maintenance: h.maintenance,
      rateLimit: {
        ...allowAll,
        startCooldown: (k) => Promise.resolve(!claimed.has(k) && (claimed.add(k), true)),
      },
    });
    expect(await upkeep.run()).toEqual({ partitionsCreated: 1, partitionsDropped: 2, refreshed: true });
    expect(await upkeep.run()).toEqual({ partitionsCreated: 0, partitionsDropped: 0, refreshed: false });
    expect(h.calls).toEqual(['partitions:3', 'drop', 'refresh']);
  });
});

describe('[T6-M-B2-C1][architect M-1] tel reads identity, identity owns the analytics switch', () => {
  const telDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'tel');
  const filesOf = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? filesOf(path) : path.endsWith('.ts') ? [path] : [];
    });

  it('no file of the tel module writes (UPDATE / INSERT / DELETE) an identity table, and its route table has no PATCH', () => {
    const files = filesOf(telDir);
    expect(files.length).toBeGreaterThan(8);
    for (const file of files)
      expect(readFileSync(file, 'utf8'), file).not.toMatch(
        /(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+identity\./i,
      );
    const routes = telemetryRoutes({
      service: new TelemetryService(harness().deps),
      identify: () => Promise.resolve(undefined),
      country: () => undefined,
    });
    expect(routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'POST /api/v1/telemetry/events',
      'POST /api/v1/telemetry/parent-session',
    ]);
  });
});
