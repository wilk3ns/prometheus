import { CampaignLabelKey, PricingCatalog } from '@prometheus/contracts';
import type { CartItem, CreditType } from '@prometheus/contracts';
import { sql } from 'kysely';
import type { ActiveCampaign, CampaignStanding } from '../domain/campaign.js';
import { catalogKey, type CatalogEntry, type PricingState } from '../domain/cart-pricing.js';
import type { PriceTable, PromoKind } from '../domain/pricing.js';
import type { Executor } from './executor.js';
import { mayHoldSeat, type HoldOrigin } from '../domain/campaign-hold.js';
import { seatStandingIn } from './campaign-holds.js';
/**
 * Reads behind the pure waterfall, taking the caller's executor so a re-price inside a `commerceTx` (L0 held) sees
 * one consistent view of wiki (via the `wiki_reader` SELECT grant), catalog prices, promo codes, the
 * Founding Beta counter and the applicant's credit heads.
 */
export type { Executor };

export async function loadCatalogEntries(
  ex: Executor,
  items: readonly CartItem[],
): Promise<Map<string, CatalogEntry>> {
  const entries = new Map<string, CatalogEntry>();
  if (items.length === 0) return entries;
  const rows = await ex
    .selectFrom('wiki.program_season_spec as s')
    .innerJoin('wiki.program as p', 'p.id', 's.program_id')
    .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
    .select([
      's.id as spec_id',
      's.program_id',
      's.admission_season',
      's.wiki_status',
      's.verification_depth',
      's.app_window_close_at',
      's.official_portal_fee_eur_cents',
      's.tuition_annual_eur',
      's.version as spec_version',
      'p.instruction_language',
      'p.degree_level',
      'p.name_en as program_name',
      'u.name_en as university_name',
      'u.country_iso2',
      'u.pricing_tier_code',
    ])
    .where((eb) =>
      eb.or(
        items.map((i) =>
          eb.and([eb('s.program_id', '=', i.program_id), eb('s.admission_season', '=', i.admission_season)]),
        ),
      ),
    )
    .execute();
  for (const r of rows) {
    entries.set(catalogKey(r.program_id, r.admission_season), {
      programId: r.program_id,
      admissionSeason: r.admission_season,
      programSeasonSpecId: r.spec_id,
      programName: r.program_name,
      universityName: r.university_name,
      wikiStatus: r.wiki_status,
      verificationDepth: r.verification_depth,
      countryIso2: r.country_iso2,
      degreeLevel: r.degree_level,
      appWindowCloseAt: r.app_window_close_at,
      pricingTier: r.pricing_tier_code,
      officialPortalFeeEurCents:
        r.official_portal_fee_eur_cents === null ? null : BigInt(r.official_portal_fee_eur_cents),
      baselineFacts: {
        tuitionAnnualEur: r.tuition_annual_eur,
        instructionLanguage: r.instruction_language,
        specVersion: r.spec_version,
      },
    });
  }
  return entries;
}

/** One price list: the id every order priced from it is pinned to, and its three tier prices (ADR-S-T7-23). */
export interface PriceList {
  readonly priceSetId: string;
  readonly prices: PriceTable;
}

const listOf = (r: {
  id: string;
  t1_eur_cents: string;
  t2_eur_cents: string;
  t3_eur_cents: string;
}): PriceList => ({
  priceSetId: r.id,
  prices: { T1: BigInt(r.t1_eur_cents), T2: BigInt(r.t2_eur_cents), T3: BigInt(r.t3_eur_cents) },
});

/** The list of `catalog` in force now: the SCHEDULED price set with the greatest `effective_from <= now()` (derived in the database, no flip job). */
export async function loadActivePriceList(ex: Executor, catalog: PricingCatalog): Promise<PriceList> {
  const r = await sql<{ id: string; t1_eur_cents: string; t2_eur_cents: string; t3_eur_cents: string }>`
    SELECT id, t1_eur_cents, t2_eur_cents, t3_eur_cents FROM commerce.active_price_set(${catalog})`.execute(
    ex,
  );
  const row = r.rows[0];
  if (row === undefined || row.id === null) throw new Error(`no price set in force for ${catalog}`);
  return listOf(row);
}

/** The list an existing order was priced from (re-pricing an order never reads today's list). */
export async function loadPriceListOfSet(ex: Executor, priceSetId: string): Promise<PriceList> {
  const r = await ex
    .selectFrom('commerce.price_set')
    .select(['id', 't1_eur_cents', 't2_eur_cents', 't3_eur_cents'])
    .where('id', '=', priceSetId)
    .executeTakeFirstOrThrow();
  return listOf(r);
}

export interface PromoRow {
  readonly code: string;
  readonly kind: PromoKind;
  readonly active: boolean;
  readonly ownerApplicantId: string | null;
  readonly beneficiaryRef: string | null;
  readonly partnerBountyCents: bigint | null;
}

export async function loadPromo(ex: Executor, code: string): Promise<PromoRow | undefined> {
  const r = await ex
    .selectFrom('commerce.promo_code')
    .selectAll()
    .where('code', '=', code)
    .executeTakeFirst();
  return r === undefined
    ? undefined
    : {
        code: r.code,
        kind: r.kind as PromoKind,
        active: r.active,
        ownerApplicantId: r.owner_applicant_id,
        beneficiaryRef: r.beneficiary_ref,
        partnerBountyCents: r.partner_bounty_cents === null ? null : BigInt(r.partner_bounty_cents),
      };
}

interface ActiveCampaignRow {
  readonly id: string;
  readonly code: string;
  readonly label_key: string;
  readonly catalog: string;
  readonly pct: number;
  readonly ends_at: Date | null;
  readonly seat_cap: number | null;
}

/** The campaign in force now (`commerce.active_campaign()`: none, or one), validated at this boundary. */
export async function loadActiveCampaign(ex: Executor): Promise<ActiveCampaign | null> {
  const r =
    await sql<ActiveCampaignRow>`SELECT id, code, label_key, catalog, pct, ends_at, seat_cap FROM commerce.active_campaign()`.execute(
      ex,
    );
  const row = r.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    code: row.code,
    labelKey: CampaignLabelKey.parse(row.label_key),
    catalog: PricingCatalog.parse(row.catalog),
    pct: row.pct,
    seatCap: row.seat_cap,
    endsAt: row.ends_at,
  };
}

/**
 * The campaign in force and the seats it holds (ADR-S-T7-23b R3): ONE seat rule, `commerce.campaign_seats_taken()`: paid orders (a refunded one keeps its seat) plus open ones; an expired, cancelled or
 * failed unpaid order frees its seat. Read unlocked for a quote; order-create and the late payment read it again under the campaign lock (`campaign-seats.ts`).
 */
export async function loadCampaignStanding(ex: Executor): Promise<CampaignStanding> {
  const active = await loadActiveCampaign(ex);
  if (active === null) return { active: null, seatsTaken: 0 };
  const r = await sql<{
    taken: number;
  }>`SELECT commerce.campaign_seats_taken(${active.id}::uuid) AS taken`.execute(ex);
  return { active, seatsTaken: r.rows[0]?.taken ?? 0 };
}

/**
 * Credit heads a new price may use: the applicant's unexpired AVAILABLE heads, plus the unexpired RESERVED heads of
 * the given orders (the order being re-priced, or the open orders a new order replaces).
 */
export async function loadUsableHeads(
  ex: Executor,
  applicantId: string,
  reservedFor: readonly string[],
): Promise<Array<{ id: string; type: CreditType; amount: bigint; expiresAtMs: number }>> {
  const rows = await ex
    .selectFrom('commerce.credit_head')
    .select(['id', 'credit_type', 'amount_eur_cents', 'expires_at', 'status', 'order_id'])
    .where('applicant_id', '=', applicantId)
    .where('expires_at', '>', sql<Date>`now()`)
    .where((eb) =>
      reservedFor.length === 0
        ? eb('status', '=', 'AVAILABLE')
        : eb.or([
            eb('status', '=', 'AVAILABLE'),
            eb.and([eb('status', '=', 'RESERVED'), eb('order_id', 'in', [...reservedFor])]),
          ]),
    )
    .execute();
  return rows.flatMap((r) =>
    r.id === null || r.credit_type === null || r.amount_eur_cents === null || r.expires_at === null
      ? []
      : [
          {
            id: r.id,
            type: r.credit_type as CreditType,
            amount: BigInt(r.amount_eur_cents),
            expiresAtMs: r.expires_at.getTime(),
          },
        ],
  );
}

/**
 * B17 (M-3 / A6) in ONE statement: the applicant's current `intake.academic_profile.profile_version` joined to
 * `matching.eligibility_match` for exactly that version. Returns the version (null without a profile) and the
 * `(program, season)` keys that are matched under it.
 */
export async function loadEligibility(
  ex: Executor,
  applicantId: string,
  items: readonly CartItem[],
): Promise<{ profileVersion: number | null; matched: ReadonlySet<string> }> {
  const programs = items.map((i) => i.program_id);
  const seasons = items.map((i) => i.admission_season);
  const r = await sql<{
    profile_version: number;
    program_id: string | null;
    admission_season: string | null;
  }>`
    SELECT ap.profile_version, s.program_id, s.admission_season
      FROM intake.academic_profile ap
      LEFT JOIN (SELECT m.applicant_id, m.profile_version, s2.program_id, s2.admission_season
                   FROM matching.eligibility_match m
                   JOIN wiki.program_season_spec s2 ON s2.id = m.program_season_spec_id) s
        ON s.applicant_id = ap.applicant_id AND s.profile_version = ap.profile_version
       AND (s.program_id, s.admission_season) IN (SELECT * FROM unnest(${programs}::text[], ${seasons}::text[]))
     WHERE ap.applicant_id = ${applicantId}::uuid`.execute(ex);
  const first = r.rows[0];
  return {
    profileVersion: first?.profile_version ?? null,
    matched: new Set(
      r.rows.flatMap((x) =>
        x.program_id === null || x.admission_season === null
          ? []
          : [catalogKey(x.program_id, x.admission_season)],
      ),
    ),
  };
}

/** Where a new seat is asked for from, and the orders that do not count against the asker (those the new one replaces). */
export interface SeatClaim {
  readonly origin: HoldOrigin;
  readonly excludeOrderIds: readonly string[];
}

/**
 * The campaign as this buyer's new order finds it: the orders it replaces count as closed already, so a seat they hold is not taken
 * (ADR-S-T7-23b section 2.2 as amended by ENG-T8). An order-create replaces nothing at this point: its own closes ran before it priced.
 */
async function campaignForClaim(
  ex: Executor,
  campaign: CampaignStanding,
  applicantId: string,
  claim: SeatClaim | null,
): Promise<Pick<PricingState, 'campaign' | 'buyerMayHoldSeat'>> {
  if (campaign.active === null || claim === null) return { campaign, buyerMayHoldSeat: true };
  const standing = await seatStandingIn(ex, {
    applicantId,
    campaignId: campaign.active.id,
    origin: claim.origin,
    excludeOrderIds: claim.excludeOrderIds,
  });
  return {
    campaign: {
      active: campaign.active,
      seatsTaken: Math.max(0, campaign.seatsTaken - standing.ownReplaceableSeats),
    },
    buyerMayHoldSeat: mayHoldSeat(claim.origin, standing),
  };
}

export async function loadPricingState(
  ex: Executor,
  args: {
    readonly items: readonly CartItem[];
    readonly catalog: PricingCatalog;
    readonly promoCode: string | null;
    readonly applicantId: string;
    readonly reservedFor: readonly string[];
    /** The NEW campaign seat this price would take; `null` for a price that takes none (a swap delta). */
    readonly seat: SeatClaim | null;
  },
): Promise<PricingState> {
  const promo = args.promoCode === null ? undefined : await loadPromo(ex, args.promoCode);
  const campaign = await loadCampaignStanding(ex);
  return {
    entries: await loadCatalogEntries(ex, args.items),
    ...(await loadActivePriceList(ex, args.catalog)),
    promo:
      promo === undefined
        ? undefined
        : {
            code: promo.code,
            kind: promo.kind,
            active: promo.active,
            ownerApplicantId: promo.ownerApplicantId,
          },
    promoUnknown: args.promoCode !== null && promo === undefined,
    ...(await campaignForClaim(ex, campaign, args.applicantId, args.seat)),
    credits: await loadUsableHeads(ex, args.applicantId, args.reservedFor),
    eligibility: await loadEligibility(ex, args.applicantId, args.items),
  };
}
