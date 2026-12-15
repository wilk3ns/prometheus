import { describe, expect, it } from 'vitest';
import { ApiError, PublicHousing, PublicProgramListItem } from '@prometheus/contracts';
import type { RateLimitPort } from '@prometheus/infra-ports';
import { systemClock, type ClockPort } from '@prometheus/kernel';
import {
  PUBLIC_READ_BUDGETS,
  publicReadThrottle,
  throttleAddress,
} from '../src/http/public-read-throttle.js';
import type { AppContext } from '../src/http/context.js';
import type { PublicWikiReader } from '../src/modules/wikipub/app/ports.js';
import { PublicWikiService } from '../src/modules/wikipub/app/public-wiki-service.js';
import {
  CATALOGUE_TTL_MS,
  CachedCatalogueReader,
} from '../src/modules/wikipub/infra/cached-catalogue-reader.js';

/**
 * [T7 R1 MEDIUM][guardrails: ADR-S-T7-03 public Wiki read model, G-NFR cost-bounded anonymous reads] the servable catalogue is memoised (an unknown or quarantined slug is a 404 from memory, no database read) and
 * the anonymous read routes have a per-address budget. Each behaviour has its failing control: the uncached reader scans on every request, an un-throttled client is never refused.
 */
class CountingReader implements PublicWikiReader {
  scans = 0;
  nodeReads = 0;
  failNext = false;
  countries() {
    return Promise.resolve([]);
  }
  universityCatalogue() {
    this.scans += 1;
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('db down'));
    }
    return Promise.resolve([{ id: 'u1', name: 'Alpha University', countryIso2: 'PL' }]);
  }
  universities() {
    this.nodeReads += 1;
    return Promise.resolve([]);
  }
  housing() {
    return Promise.resolve([]);
  }
  programsOf() {
    return Promise.resolve([]);
  }
  programIndex() {
    return Promise.resolve([]);
  }
  programCatalogue() {
    this.scans += 1;
    return Promise.resolve(['p1']);
  }
  program() {
    this.nodeReads += 1;
    return Promise.resolve(undefined);
  }
  specsOf() {
    return Promise.resolve([]);
  }
}

const clockAt = () => {
  let ms = Date.UTC(2026, 11, 13);
  return { clock: { now: () => new Date(ms) }, advance: (by: number) => (ms += by) };
};

describe('[T7-R1] the memoised catalogue', () => {
  it('N random slugs cost ONE scan per catalogue and no node read; the uncached reader scans every time (control)', async () => {
    const { clock } = clockAt();
    const inner = new CountingReader();
    const service = new PublicWikiService(new CachedCatalogueReader(inner, clock));
    for (let i = 0; i < 20; i += 1) {
      await expect(service.university(`no-such-${i}`)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.program(`no-such-${i}`)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(inner.scans).toBe(2);
    expect(inner.nodeReads).toBe(0);

    const control = new CountingReader();
    const uncached = new PublicWikiService(control);
    for (let i = 0; i < 20; i += 1) await uncached.university(`no-such-${i}`).catch(() => undefined);
    expect(control.scans).toBe(20);
  });

  it('the catalogue is read again after the TTL, concurrent callers share one scan, and a failed scan is not kept', async () => {
    const { clock, advance } = clockAt();
    const inner = new CountingReader();
    const reader = new CachedCatalogueReader(inner, clock);
    await Promise.all([
      reader.universityCatalogue(),
      reader.universityCatalogue(),
      reader.universityCatalogue(),
    ]);
    expect(inner.scans).toBe(1);
    advance(CATALOGUE_TTL_MS - 1);
    await reader.universityCatalogue();
    expect(inner.scans).toBe(1);
    advance(2);
    await reader.universityCatalogue();
    expect(inner.scans).toBe(2);
    advance(CATALOGUE_TTL_MS + 1);
    inner.failNext = true;
    await expect(reader.universityCatalogue()).rejects.toThrow('db down');
    await expect(reader.universityCatalogue()).resolves.toHaveLength(1);
    expect(inner.scans).toBe(4);
  });

  it('the TTL stays under the 300 s the response may be cached for', () => {
    expect(CATALOGUE_TTL_MS).toBeLessThanOrEqual(300_000);
  });
});

describe('[T7-R1] the per-address budget of the anonymous reads', () => {
  const ctx = (ip: string | undefined) => ({ get: () => ip }) as unknown as AppContext;
  const windowed = (): { port: RateLimitPort; keys: string[] } => {
    const counts = new Map<string, number>();
    const keys: string[] = [];
    const port = {
      hit: (key: string, limit: number) => {
        keys.push(key);
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return Promise.resolve({ allowed: n <= limit, retryAfterSeconds: 42 });
      },
    } as unknown as RateLimitPort;
    return { port, keys };
  };

  it('the request over the budget is a 429 with Retry-After material; another address and another bucket still pass (controls)', async () => {
    const { port, keys } = windowed();
    const throttle = publicReadThrottle({
      rateLimit: port,
      ipRef: (ip) => `ref-${ip.length}-${ip.charCodeAt(0) + ip.charCodeAt(2)}`,
      log: () => undefined,
      clock: systemClock,
    });
    const { limit } = PUBLIC_READ_BUDGETS.priceQuote;
    for (let i = 0; i < limit; i += 1) await throttle.enforce(ctx('1.1.1.1'), 'priceQuote');
    const over = await throttle.enforce(ctx('1.1.1.1'), 'priceQuote').catch((e: unknown) => e);
    expect(over).toBeInstanceOf(ApiError);
    expect(over).toMatchObject({ code: 'RATE_LIMITED', extras: { retryAfterSeconds: 42 } });
    await throttle.enforce(ctx('2.2.2.2'), 'priceQuote');
    await throttle.enforce(ctx('1.1.1.1'), 'wiki');
    expect(keys.every((k) => !k.includes('1.1.1.1'))).toBe(true); // only the opaque reference is a key
  });

  it('a limiter outage fails OPEN (public data, the CDN still answers) and is logged P2 ONCE per window, again after it', async () => {
    const events: Record<string, unknown>[] = [];
    let at = 1_000_000;
    const clock: ClockPort = { now: () => new Date(at) };
    const down = { hit: () => Promise.reject(new Error('valkey down')) } as unknown as RateLimitPort;
    const throttle = publicReadThrottle({
      rateLimit: down,
      ipRef: (ip) => ip,
      log: (e) => events.push(e),
      clock,
    });
    await expect(throttle.enforce(ctx('3.3.3.3'), 'wiki')).resolves.toBeUndefined();
    expect(events).toEqual([{ event: 'PUBLIC_READ_RATE_LIMIT_STORE_DOWN', severity: 'P2' }]);
    // FAILING CONTROL of the flood: 500 more reads inside the window add no line
    for (let i = 0; i < 500; i += 1) await throttle.enforce(ctx('3.3.3.3'), 'wiki');
    expect(events).toHaveLength(1);
    at += 60_000; // the next window logs once more
    await throttle.enforce(ctx('3.3.3.3'), 'wiki');
    expect(events).toHaveLength(2);
  });

  it('[R1 C2 MED-3] one IPv6 /64 shares ONE budget: 300 reads spread over distinct addresses of a /64 are throttled; another /64 and an IPv4 address are the controls', async () => {
    const { port } = windowed();
    const throttle = publicReadThrottle({
      rateLimit: port,
      ipRef: (ip) => ip,
      log: () => undefined,
      clock: systemClock,
    });
    const { limit } = PUBLIC_READ_BUDGETS.wiki;
    for (let i = 0; i < limit; i += 1)
      await throttle.enforce(ctx(`2001:db8:1:2:${i.toString(16)}::${(i * 7).toString(16)}`), 'wiki');
    const over = await throttle.enforce(ctx('2001:db8:1:2:ffff::1'), 'wiki').catch((e: unknown) => e);
    expect(over).toMatchObject({ code: 'RATE_LIMITED' });
    await throttle.enforce(ctx('2001:db8:1:3::1'), 'wiki');
    await throttle.enforce(ctx('203.0.113.9'), 'wiki');
  });

  it('[R1 C2 MED-3] throttleAddress: the /64 of every spelling, the IPv4 of a mapped address, an IPv4 as itself', () => {
    const same = [
      '2001:db8:1:2::',
      '2001:DB8:1:2:0:0:0:1',
      '2001:db8:1:2:aaaa:bbbb:cccc:dddd',
      '2001:db8:1:2::1%eth0',
    ];
    for (const ip of same) expect(throttleAddress(ip)).toBe('2001:db8:1:2::/64');
    expect(throttleAddress('2001:db8:1:3::1')).not.toBe(throttleAddress('2001:db8:1:2::1'));
    expect(throttleAddress('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(throttleAddress('::ffff:cb00:7109')).toBe('203.0.113.9');
    expect(throttleAddress('203.0.113.9')).toBe('203.0.113.9');
    expect(throttleAddress('::1')).toBe('0:0:0:0::/64');
    expect(throttleAddress('unknown')).toBe('unknown');
  });
});

describe('[T7 R1 C2 NIT] the public Wiki contract pins its official URLs to https', () => {
  const item = {
    key: 'k',
    slug: 's',
    university_key: 'u',
    name_en: 'n',
    name_local: null,
    degree_level: 'BSC',
    field_code: 'CS',
    instruction_language: 'EN',
    duration_semesters: 6,
    ects_total: null,
    official_program_url: 'https://uni.example/program',
  };
  const housing = {
    rates_season: '2026-FALL',
    official_info_url: 'https://uni.example/housing',
    monthly_min_eur: null,
    monthly_max_eur: null,
    total_places: null,
    citations: [],
    verified_at: '2026-12-01T00:00:00.000Z',
  };

  it('official_program_url: https passes; javascript:, http: and data: are refused', () => {
    expect(PublicProgramListItem.safeParse(item).success).toBe(true); // CONTROL
    for (const url of ['javascript:alert(1)', 'http://uni.example/program', 'data:text/html,x'])
      expect(PublicProgramListItem.safeParse({ ...item, official_program_url: url }).success, url).toBe(
        false,
      );
  });

  it('official_info_url: https passes; javascript:, http: and data: are refused', () => {
    expect(PublicHousing.safeParse(housing).success).toBe(true); // CONTROL
    for (const url of ['javascript:alert(1)', 'http://uni.example/housing', 'data:text/html,x'])
      expect(PublicHousing.safeParse({ ...housing, official_info_url: url }).success, url).toBe(false);
  });
});
