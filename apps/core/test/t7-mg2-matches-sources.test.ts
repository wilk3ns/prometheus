import { describe, expect, it } from 'vitest';
import {
  ApiError,
  checkoutLockOf,
  DEADLINE_BUFFER_MS,
  MatchDetailResponse,
  PersistedMatchesResponse,
} from '@prometheus/contracts';
import { fixedClock } from '@prometheus/kernel';
import type { PublicWikiReader, SpecRow } from '../src/modules/wikipub/app/ports.js';
import { PublicWikiService } from '../src/modules/wikipub/app/public-wiki-service.js';
import {
  PersistedMatchesService,
  type PersistedMatchesPort,
  type PersistedMatchView,
} from '../src/modules/matching/index.js';

/**
 * [T7 M-0.G2] the matches read model's gaps: the sources behind a match (owner-only, the public wiki's allow-list), the LIST price per programme, and the 72 h checkout lock. Each behaviour has its failing
 * control (a foreign id, a non-servable season, a quote in the stored citation, the boundary instant).
 */
const NOW = new Date('2027-03-01T10:00:00.000Z');
const clock = fixedClock(NOW);
const APPLICANT = '11111111-1111-4111-8111-111111111111';
const MATCH = '22222222-2222-4222-8222-222222222222';

const spec = (over: Partial<SpecRow> = {}): SpecRow => ({
  programId: 'p1',
  season: '2027-FALL',
  tuitionAnnualEur: 3000,
  scholarshipWaiverCodes: ['MERIT_A'],
  minEnglishRequirements: { min_cefr: 'B2', accepted_tests: [], rejected_tests: [], other_accepted: [] },
  requiredEntranceExams: [],
  appWindowOpenAt: null,
  appWindowCloseAt: new Date('2027-06-01T00:00:00.000Z'),
  qualifiedDocsDeadlineAt: null,
  classesStartDate: null,
  officialPortalFeeEurCents: 7500,
  verificationDepth: 'DEEP_VERIFIED',
  citations: [
    {
      field_path: 'tuition_annual_eur',
      source_url: 'https://uni.example/fees',
      retrieved_at: '2027-01-02T00:00:00Z',
      verbatim_quote: 'SECRET QUOTE',
      snapshot_id: 'snap-1',
    },
    { field_path: 'bad', source_url: 'http://insecure.example/x', retrieved_at: '2027-01-02T00:00:00Z' },
  ],
  verifiedAt: new Date('2027-01-03T00:00:00.000Z'),
  ...over,
});

function wiki(specs: readonly SpecRow[], program = true): PublicWikiService {
  const reader = {
    program: () =>
      Promise.resolve(
        program
          ? {
              id: 'p1',
              universityId: 'u1',
              nameEn: 'Computer Science',
              nameLocal: null,
              degreeLevel: 'BACHELOR',
              fieldCode: 'CS',
              instructionLanguage: 'en',
              durationSemesters: 6,
              ectsTotal: null,
              officialProgramUrl: 'https://uni.example/cs',
            }
          : undefined,
      ),
    specsOf: () => Promise.resolve(specs),
    universities: () =>
      Promise.resolve([
        {
          id: 'u1',
          nameEn: 'Alpha University',
          officialDomain: 'uni.example',
        },
      ]),
  } as unknown as PublicWikiReader;
  return new PublicWikiService(reader);
}

const view = (over: Partial<PersistedMatchView> = {}): PersistedMatchView => ({
  matchId: MATCH,
  fitTier: 'ELIGIBLE_NOW',
  matchScore: 80,
  l3Boost: 0,
  reasons: [],
  actionFlags: [],
  isShortlisted: false,
  profileVersion: 1,
  programId: 'p1',
  programNameEn: 'Computer Science',
  degreeLevel: 'BACHELOR',
  instructionLanguage: 'en',
  universityId: 'u1',
  universityNameEn: 'Alpha University',
  countryIso2: 'PL',
  cityNameEn: null,
  pricingTierCode: 'T2',
  admissionSeason: '2027-FALL',
  tuitionAnnualEur: 3000,
  appWindowCloseAt: '2027-06-01T00:00:00.000Z',
  ...over,
});

function service(rows: PersistedMatchView[], sources: PublicWikiService) {
  const port: PersistedMatchesPort = {
    latestProfileVersion: () => Promise.resolve(1),
    list: () => Promise.resolve(rows),
    setShortlisted: () => Promise.resolve(true),
    programOf: (applicant, id) =>
      Promise.resolve(
        applicant === APPLICANT && id === MATCH
          ? { programId: 'p1', admissionSeason: '2027-FALL' }
          : undefined,
      ),
    profileSummary: () => Promise.resolve(undefined),
  };
  return new PersistedMatchesService(
    port,
    { holds: () => Promise.resolve([]) },
    { prices: { tierPrices: () => Promise.resolve({ T1: 4500, T2: 6500, T3: 8500 }) }, sources, clock },
  );
}

describe('[T7 M-0.G2] checkout lock (ENG-T4 §3.1 DEADLINE_BUFFER, one definition)', () => {
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  it('locks at exactly 72 h and under, opens one millisecond beyond (control: the cart rule is the same function)', () => {
    expect(checkoutLockOf(at(DEADLINE_BUFFER_MS), NOW)).toBe('DEADLINE_BUFFER');
    expect(checkoutLockOf(at(DEADLINE_BUFFER_MS + 1), NOW)).toBeNull();
    expect(checkoutLockOf(at(-1), NOW)).toBe('DEADLINE_BUFFER');
  });
});

describe('[T7 M-0.G2] GET /matches: unit list price and checkout lock', () => {
  it('prices a card from its catalogue tier, and an unknown tier has no price rather than a guess', async () => {
    const out = PersistedMatchesResponse.parse(
      await service(
        [view(), view({ matchId: '33333333-3333-4333-8333-333333333333', pricingTierCode: 'T9' })],
        wiki([spec()]),
      ).list(APPLICANT, { fitTier: undefined, country: undefined, shortlistedOnly: false }),
    );
    expect(out.matches.map((m) => m.unit_list_price_eur_cents)).toEqual([6500, null]);
  });

  it('locks a programme closing within 72 h and leaves one beyond it open', async () => {
    const out = PersistedMatchesResponse.parse(
      await service(
        [
          view({ appWindowCloseAt: new Date(NOW.getTime() + DEADLINE_BUFFER_MS).toISOString() }),
          view({
            matchId: '33333333-3333-4333-8333-333333333333',
            appWindowCloseAt: new Date(NOW.getTime() + DEADLINE_BUFFER_MS + 1000).toISOString(),
          }),
        ],
        wiki([spec()]),
      ).list(APPLICANT, { fitTier: undefined, country: undefined, shortlistedOnly: false }),
    );
    expect(out.matches.map((m) => m.checkout_lock)).toEqual(['DEADLINE_BUFFER', null]);
  });
});

describe('[T7 M-0.G2] GET /matches/:id: the sources behind a match', () => {
  it('answers the allow-listed season: https citations only, no quote, no snapshot id, official URL and domain', async () => {
    const out = MatchDetailResponse.parse(await service([view()], wiki([spec()])).detail(APPLICANT, MATCH));
    expect(out.program.official_program_url).toBe('https://uni.example/cs');
    expect(out.university.official_domain).toBe('uni.example');
    expect(out.season.verification_depth).toBe('DEEP_VERIFIED');
    expect(out.season.official_portal_fee_eur_cents).toBe(7500);
    expect(out.season.citations).toEqual([
      {
        field_path: 'tuition_annual_eur',
        source_url: 'https://uni.example/fees',
        retrieved_at: '2027-01-02T00:00:00Z',
      },
    ]);
    const wire = JSON.stringify(out);
    expect(wire).not.toContain('SECRET QUOTE');
    expect(wire).not.toContain('snap-1');
    expect(wire).not.toContain('insecure.example');
  });

  it('CONTROL: another applicant, an unknown match, a season that is not servable and a programme that is not servable are all the same 404', async () => {
    const s = service([view()], wiki([spec({ season: '2026-FALL' })]));
    await expect(s.detail('99999999-9999-4999-8999-999999999999', MATCH)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(s.detail(APPLICANT, '44444444-4444-4444-8444-444444444444')).rejects.toBeInstanceOf(
      ApiError,
    );
    await expect(s.detail(APPLICANT, MATCH)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service([view()], wiki([spec()], false)).detail(APPLICANT, MATCH)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('[T7 M-0.G2] GET /matches/profile-summary', () => {
  it('is 404 before the intake is confirmed (no profile, no invented one)', async () => {
    await expect(service([view()], wiki([spec()])).profileSummary(APPLICANT)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
