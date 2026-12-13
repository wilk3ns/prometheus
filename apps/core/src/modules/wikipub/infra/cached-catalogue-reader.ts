import type { ClockPort } from '@prometheus/kernel';
import type { PublicWikiReader } from '../app/ports.js';

/**
 * How long the servable catalogue (the ids behind every slug) is kept in this process. It stays well under the 300 s the response itself may be cached for (`PUBLIC_CACHE_CONTROL`), so the memo adds at most one
 * minute to the time a quarantine takes to reach a visitor who bypasses the CDN; and the node reads that carry content (`universities`, `program`, `specsOf`) are NOT memoised, so a quarantined node never
 * serves content from this cache: at worst its slug still resolves for a minute and the uncached read then answers the same 404 as an unknown key.
 */
export const CATALOGUE_TTL_MS = 60_000;

/** One value kept for a TTL; a refresh is single-flight and a failed load is dropped (never kept, never replaces a newer value). */
class TtlMemo<T> {
  private current: { readonly expiresAtMs: number; readonly value: Promise<T> } | undefined;
  constructor(
    private readonly clock: ClockPort,
    private readonly ttlMs: number,
    private readonly load: () => Promise<T>,
  ) {}

  get(): Promise<T> {
    const now = this.clock.now().getTime();
    if (this.current !== undefined && this.current.expiresAtMs > now) return this.current.value;
    const entry = { expiresAtMs: now + this.ttlMs, value: this.load() };
    this.current = entry;
    entry.value.catch(() => {
      if (this.current === entry) this.current = undefined;
    });
    return entry.value;
  }
}

/**
 * A reader that memoises the two catalogue scans (R1: every slug lookup of `/wiki/universities/:slug` and `/wiki/programs/:slug` ran a full scan, so a flood of random slugs saturated the pool). A refresh is
 * single-flight (concurrent callers share one scan) and a failed scan is never kept. An unknown or quarantined slug is then a 404 decided from memory, with no database read at all.
 */
export class CachedCatalogueReader implements PublicWikiReader {
  private readonly universityIds: TtlMemo<Awaited<ReturnType<PublicWikiReader['universityCatalogue']>>>;
  private readonly programIds: TtlMemo<readonly string[]>;
  private readonly programRows: TtlMemo<Awaited<ReturnType<PublicWikiReader['programIndex']>>>;

  constructor(
    private readonly inner: PublicWikiReader,
    clock: ClockPort,
    ttlMs: number = CATALOGUE_TTL_MS,
  ) {
    this.universityIds = new TtlMemo(clock, ttlMs, () => inner.universityCatalogue());
    this.programIds = new TtlMemo(clock, ttlMs, () => inner.programCatalogue());
    this.programRows = new TtlMemo(clock, ttlMs, () => inner.programIndex());
  }

  universityCatalogue() {
    return this.universityIds.get();
  }

  programCatalogue() {
    return this.programIds.get();
  }

  programIndex() {
    return this.programRows.get();
  }

  countries(season: string | undefined) {
    return this.inner.countries(season);
  }
  universities(ids: readonly string[]) {
    return this.inner.universities(ids);
  }
  housing(universityId: string) {
    return this.inner.housing(universityId);
  }
  programsOf(universityId: string) {
    return this.inner.programsOf(universityId);
  }
  program(id: string) {
    return this.inner.program(id);
  }
  specsOf(programId: string) {
    return this.inner.specsOf(programId);
  }
}
