import { describe, expect, it } from 'vitest';
import { ApiError, TelemetryBatch, TELEMETRY_MAX_EVENTS } from '@prometheus/contracts';
import type { CachePort, RateLimitPort, StreamEntry, StreamPort } from '@prometheus/infra-ports';
import { fixedClock, type IdGen, type Uuid } from '@prometheus/kernel';
import {
  SERVER_EVENT_NAMES,
  TELEMETRY_STREAM,
  TelemetryDrain,
  TelemetryRejectedError,
  TelemetryService,
  TelemetryUpkeep,
  assertClientAuthority,
  assertZeroPiiOrSecrets,
  clampOccurredAt,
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
  get(k: string) {
    return Promise.resolve(this.m.get(k));
  }
  set(k: string, v: string) {
    this.m.set(k, v);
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
  close: () => Promise.resolve(),
};

function harness(over: { optedOut?: boolean; orderOpen?: boolean; limited?: boolean } = {}) {
  const stream = new MemoryStream();
  const nonces = new MemoryCache();
  const calls: string[] = [];
  const state = { open: over.orderOpen ?? true };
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
    optOut: { isOptedOut: () => Promise.resolve(over.optedOut ?? false), set: () => Promise.resolve() },
    parents: {
      resolve: (t) =>
        Promise.resolve(
          t === 'parent-link-token-1234' ? { orderId: 'order-1', open: state.open } : undefined,
        ),
      isOpen: () => Promise.resolve(state.open),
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

  it('answers 429 when the per-IP limit is hit, and 503 when no stream is composed', async () => {
    const limited = harness({ limited: true });
    await expect(limited.svc.ingest(batch(), limited.ctx)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    const none = new TelemetryService({ ...harness().deps, stream: undefined });
    await expect(none.ingest(batch(), harness().ctx)).rejects.toBeInstanceOf(ApiError);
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
    h.state.open = false; // PAID or REVOKED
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

  it('revokeParentNonce kills the nonce of an order explicitly', async () => {
    const h = harness();
    const ptn = await h.svc.mintParentNonce('1.1.1.1', 'parent-link-token-1234');
    await h.svc.revokeParentNonce('order-1');
    await h.svc.ingest(batch(), { ...h.ctx, parentNonce: ptn });
    expect(h.stream.entries).toHaveLength(0);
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
    const drain = new TelemetryDrain({ stream, sink, rateLimit: allowAll, log: () => undefined });
    await expect(drain.drainOnce()).rejects.toThrow('db down');
    expect(stream.entries).toHaveLength(4);
    fail = false;
    expect(await drain.drainOnce()).toEqual({ written: 3, dropped: 1 });
    expect(stream.entries).toHaveLength(0);
    expect(written.map((r) => r.event.eventId)).toEqual([EV(1), EV(2), EV(3)]);
  });

  it('MAXLEN: the oldest entries are dropped beyond the cap; a second replica holding the drain claim does nothing', async () => {
    const stream = new MemoryStream();
    for (let i = 0; i < 12; i += 1) await stream.append(TELEMETRY_STREAM, { p: String(i) }, 10);
    expect(stream.entries).toHaveLength(10);
    const busy = new TelemetryDrain({
      stream,
      sink: { write: () => Promise.resolve({ rejected: 0 }) },
      rateLimit: { ...allowAll, startCooldown: () => Promise.resolve(false) },
      log: () => undefined,
    });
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
