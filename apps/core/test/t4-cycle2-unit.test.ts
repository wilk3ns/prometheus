import { describe, expect, it } from 'vitest';
import { ApiError } from '@prometheus/contracts';
import {
  DbBusyError,
  SerializableRetriesExhaustedError,
  TxRetriesExhaustedError,
  type Database,
} from '@prometheus/db';
import { FOUNDING_BETA_SEED } from './fixtures/campaign-seed.js';
import { apiErrorOf } from '../src/http/problem.js';
import { CommerceRunner } from '../src/modules/commerce/infra/commerce-runner.js';
import {
  priceFromState,
  priceSwapDelta,
  type PricingContext,
  type PricingState,
} from '../src/modules/commerce/index.js';

/** [T4-REVIEW-C1] review cycle 1: M-11 (Stripe minimum on swap deltas) and NIT-2 (error mapping). */
const ctx: PricingContext = {
  applicantId: 'a',
  isAddOn: true,
  residenceCountry: 'AZ',
  nowUtc: new Date('2026-12-01T00:00:00Z'),
  catalog: 'OPTION_C_VAT_INCLUSIVE',
  azVatRegime: 'POST_STS_INCLUSIVE',
  campaignsEnabled: false,
  vatTin: {},
};
const state = (): PricingState => ({
  priceSetId: '00000000-0000-7000-8000-0000000000aa',
  entries: new Map([
    [
      'p|2027-FALL',
      {
        programId: 'p',
        admissionSeason: '2027-FALL',
        programSeasonSpecId: 's',
        programName: 'P',
        universityName: 'U',
        officialPortalFeeEurCents: null,
        baselineFacts: { tuitionAnnualEur: 4000, instructionLanguage: 'en', specVersion: 1 },
        wikiStatus: 'ACTIVE',
        verificationDepth: 'BASELINE',
        countryIso2: 'PL',
        degreeLevel: 'BACHELOR',
        appWindowCloseAt: new Date('2027-07-15T00:00:00Z'),
        pricingTier: 'T2',
      },
    ],
  ]),
  prices: { T1: 4900n, T2: 7200n, T3: 9500n },
  promo: undefined,
  promoUnknown: false,
  campaign: { active: FOUNDING_BETA_SEED, seatsTaken: 0 },
  buyerMayHoldSeat: true,
  credits: [],
  eligibility: { profileVersion: 3, matched: new Set(['p|2027-FALL']) },
});
const item = { program_id: 'p', admission_season: '2027-FALL' };

describe('[T5-G3][B10][M-11 superseded by ENG-T5 section 3.2] swap delta pricing', () => {
  const facts = (delta: bigint) => ({
    applicationId: 'app',
    oldItemId: 'item',
    oldEntitledCents: 7200n - delta,
    newPriceCents: 7200n,
    deltaCents: delta,
  });
  const head = (id: string, amount: bigint) => ({ id, type: 'SWAP_CREDIT' as const, amount, expiresAtMs: 1 });

  it('a 1..49 cent delta is never priced: planSwap waives it (UPGRADE_WAIVED), priceSwapDelta refuses it', () => {
    for (const delta of [1n, 30n, 49n]) {
      const r = priceSwapDelta({ item, facts: facts(delta), listPriceCents: 7200n, state: state(), ctx });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.failure.kind).toBe('SWAP_REFUSED');
    }
  });

  it('a delta of 50 cents or more is charged in full, with no promo, no Beta and no cart floor', () => {
    const r = priceSwapDelta({ item, facts: facts(50n), listPriceCents: 7200n, state: state(), ctx });
    expect(r.ok && r.cart.priced.totals.gross).toBe(50n);
    expect(r.ok && r.cart.priced.campaign).toBeNull();
    expect(r.ok && r.cart.priced.promoCode).toBe(null);
    expect(r.ok && r.cart.swap?.deltaCents).toBe(50n);
  });

  it('[ADR-S-T7-23b] a swap delta is never a campaign order: with a campaign in force, seats free and the switch on, the delta is priced exactly as without one', () => {
    const on = { ...ctx, campaignsEnabled: true };
    const without = priceSwapDelta({ item, facts: facts(900n), listPriceCents: 7200n, state: state(), ctx });
    const withCampaign = priceSwapDelta({
      item,
      facts: facts(900n),
      listPriceCents: 7200n,
      state: state(),
      ctx: on,
    });
    expect(withCampaign).toEqual(without);
    expect(withCampaign.ok && withCampaign.cart.priced.campaign).toBeNull();
    expect(withCampaign.ok && withCampaign.cart.appliedCampaign).toBeNull();
    expect(withCampaign.ok && withCampaign.cart.priced.tier1Kind).toBe('NONE');
    expect(withCampaign.ok && withCampaign.cart.priced.totals.gross).toBe(900n);
  });

  it('H10: 30 cents of swap credit on a delta of 60 is backed off to 10, leaving a chargeable 50 cents', () => {
    const st: PricingState = { ...state(), credits: [head('c1', 30n)] };
    const r = priceSwapDelta({ item, facts: facts(60n), listPriceCents: 7200n, state: st, ctx });
    expect(r.ok && r.cart.priced.totals.swapCreditUsed).toBe(10n);
    expect(r.ok && r.cart.priced.totals.gross).toBe(50n);
  });
});

describe('[T4-REVIEW-C1][NIT-2] error mapping', () => {
  it('exhausted SERIALIZABLE retries are 503 with Retry-After; other errors stay untyped (500)', () => {
    const mapped = apiErrorOf(new SerializableRetriesExhaustedError('x'));
    expect(mapped?.status).toBe(503);
    expect(mapped?.extras.retryAfterSeconds).toBe(1);
    expect(apiErrorOf(new Error('boom'))).toBeUndefined();
  });

  it('[L1] deadlock and serialization are distinct 503 details, each with Retry-After, also after retries are exhausted', () => {
    const detail = (e: unknown) => apiErrorOf(e)?.detail;
    expect(detail(new DbBusyError('DEADLOCK', new Error('x')))).toBe('contention: deadlock');
    expect(detail(new DbBusyError('SERIALIZATION', new Error('x')))).toBe(
      'contention: serialization failure',
    );
    expect(detail(new DbBusyError('LOCK_TIMEOUT', new Error('x')))).toBe('contention: lock timeout');
    expect(detail(new DbBusyError('STATEMENT_TIMEOUT', new Error('x')))).toBe(
      'contention: statement timeout',
    );
    const exhausted = (failure: 'DEADLOCK' | 'SERIALIZATION') =>
      new TxRetriesExhaustedError('x', { cause: new DbBusyError(failure, new Error('y')) });
    expect(detail(exhausted('DEADLOCK'))).toBe('contention: deadlock (retries exhausted)');
    expect(detail(exhausted('SERIALIZATION'))).toBe('contention: serialization failure (retries exhausted)');
    for (const e of [new DbBusyError('DEADLOCK', null), exhausted('SERIALIZATION')]) {
      expect(apiErrorOf(e)?.status).toBe(503);
      expect(apiErrorOf(e)?.extras.retryAfterSeconds).toBe(3);
    }
  });

  it('a concurrent duplicate (23505) inside a commerce unit of work is 409 STATE_CONFLICT', async () => {
    const duplicate = Object.assign(new Error('duplicate key'), { code: '23505' });
    const db = {
      transaction: () => ({ setIsolationLevel: () => ({ execute: () => Promise.reject(duplicate) }) }),
    } as unknown as Database;
    const runner = new CommerceRunner(db, undefined, () => undefined, { driverPermits: 1 });
    const error: unknown = await runner.http(undefined, () => Promise.resolve(1)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
  });
});

describe('[T4-B17][M-3][A6] eligibility match gate (no bypass)', () => {
  it('prices a matched programme and freezes the profile version it was matched under', () => {
    const r = priceFromState([item], null, state(), ctx);
    expect(r.ok && r.cart.matchedProfileVersion).toBe(3);
  });
  it('refuses a programme absent from eligibility_match for the current profile version (OUT_OF_CATALOG)', () => {
    const r = priceFromState(
      [item],
      null,
      { ...state(), eligibility: { profileVersion: 3, matched: new Set() } },
      ctx,
    );
    expect(r).toEqual({ ok: false, failure: { kind: 'OUT_OF_CATALOG', programId: 'p' } });
  });
  it('[T5-M-C][TC-13 Q2] no profile version is checked ONCE, before any line: OUT_OF_CATALOG for a cart AND for an empty cart (never a version 0)', () => {
    const noProfile = {
      ...state(),
      eligibility: { profileVersion: null, matched: new Set(['p|2027-FALL']) },
    };
    expect(priceFromState([item], null, noProfile, ctx)).toEqual({
      ok: false,
      failure: { kind: 'OUT_OF_CATALOG', programId: 'p' },
    });
    expect(priceFromState([], null, noProfile, ctx)).toEqual({
      ok: false,
      failure: { kind: 'OUT_OF_CATALOG', programId: '' },
    });
    // CONTROL: with a version, an empty cart is the cart's own refusal, and the priced version is the real one (3), not a fallback
    expect(priceFromState([], null, state(), ctx)).toMatchObject({
      ok: false,
      failure: { kind: 'EMPTY_CART' },
    });
  });
  it('refuses everything when the applicant has no profile at all', () => {
    const r = priceFromState(
      [item],
      null,
      { ...state(), eligibility: { profileVersion: null, matched: new Set(['p|2027-FALL']) } },
      ctx,
    );
    expect(r.ok).toBe(false);
  });
});
