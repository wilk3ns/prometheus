/**
 * The circuit breakers CB-01 .. CB-06 of WF-15 (ENG-T6 section 6 M2/M6), as PURE functions of measured inputs: no clock, no I/O. Every threshold, minimum sample and
 * action below is the figure of the spec line it cites; a number that is not in the spec is not in this file. The caller reads the inputs (`BreakerInputsPort`), asks
 * for the evaluation and hands the result to the database definer `econ.record_breaker_evaluation`, which keeps RED sticky and trips only the flags of its breaker.
 *
 * Rates are compared as integers (`events * 1000 > pct_x10 * samples`), never as floating point, so an edge such as exactly 0.30 % is decided by arithmetic.
 */
export const BREAKER_IDS = ['CB-01', 'CB-02', 'CB-03', 'CB-04', 'CB-05', 'CB-06'] as const;
export type BreakerId = (typeof BREAKER_IDS)[number];
export type BreakerState = 'GREEN' | 'YELLOW' | 'RED';

const RANK: Readonly<Record<BreakerState, number>> = { GREEN: 0, YELLOW: 1, RED: 2 };
export const stateRank = (state: BreakerState): number => RANK[state];
export const worseOf = (a: BreakerState, b: BreakerState): BreakerState => (RANK[a] >= RANK[b] ? a : b);

/** A metric the breaker stores in `econ.breaker_state.metrics_json`: numbers, booleans and short codes only (never an id of a person). */
export type MetricValue = number | boolean | string | null | readonly string[];

export interface BreakerEvaluation {
  readonly id: BreakerId;
  readonly state: BreakerState;
  readonly metrics: Readonly<Record<string, MetricValue>>;
  /** The feature flags this evaluation trips (RED only; the database refuses a flag of another breaker). */
  readonly tripFlags: readonly string[];
}

// ---- CB-01: voice cost and Intake -> Paid conversion ---------------------------------------------------------------------------------------------------------
export const CB01 = {
  minSamples: 25,
  /** 7-day voice cost per paid CART above this is Yellow. */
  voicePerPaidCartUsd: 4.75,
  dailyVoiceYellowUsd: 40,
  dailyVoiceRedUsd: 50,
  /** The Seed flag (`seed_breaker_thresholds`) raises the daily Red line. */
  dailyVoiceRedSeedUsd: 150,
  /** Intake -> Paid below this share (per mille) over 7 days is Red. */
  conversionRedPerMille: 120,
} as const;

export interface Cb01Input {
  readonly voiceCostUsd7d: number;
  readonly paidCarts7d: number;
  readonly voiceCostUsd24h: number;
  readonly intakeCompleted7d: number;
  readonly intakePaid7d: number;
  readonly seedThresholds: boolean;
}

export function evaluateCb01(i: Cb01Input): BreakerEvaluation {
  const enoughCarts = i.paidCarts7d >= CB01.minSamples;
  const enoughIntakes = i.intakeCompleted7d >= CB01.minSamples;
  const costPerCart = i.paidCarts7d > 0 ? i.voiceCostUsd7d / i.paidCarts7d : null;
  const dailyRed = i.seedThresholds ? CB01.dailyVoiceRedSeedUsd : CB01.dailyVoiceRedUsd;
  const red =
    (enoughIntakes && i.intakePaid7d * 1000 < CB01.conversionRedPerMille * i.intakeCompleted7d) ||
    i.voiceCostUsd24h > dailyRed;
  const yellow =
    (enoughCarts && i.voiceCostUsd7d > CB01.voicePerPaidCartUsd * i.paidCarts7d) ||
    i.voiceCostUsd24h > CB01.dailyVoiceYellowUsd;
  const state: BreakerState = red ? 'RED' : yellow ? 'YELLOW' : 'GREEN';
  return {
    id: 'CB-01',
    state,
    tripFlags: state === 'RED' ? ['cold_utm_chat_first'] : [],
    metrics: {
      voice_cost_usd_7d: i.voiceCostUsd7d,
      paid_carts_7d: i.paidCarts7d,
      voice_cost_per_paid_cart_usd: costPerCart,
      voice_cost_usd_24h: i.voiceCostUsd24h,
      intake_completed_7d: i.intakeCompleted7d,
      intake_paid_7d: i.intakePaid7d,
      seed_thresholds: i.seedThresholds,
    },
  };
}

// ---- CB-02: first-attempt AZ card approval ------------------------------------------------------------------------------------------------------------------
export const CB02 = { minSamples: 10, yellowBelowPct: 80, redBelowPct: 72, maxBinsListed: 5 } as const;

export interface Cb02Input {
  /** Orders whose FIRST payment attempt (attempt 1) was made with an AZ-issued card in the last 72 hours. */
  readonly attempts72h: number;
  readonly approved72h: number;
  /** Issuer BIN prefixes (6 digits, public issuer data) of the declined first attempts, most frequent first. */
  readonly failingBins: readonly string[];
}

export function evaluateCb02(i: Cb02Input): BreakerEvaluation {
  const enough = i.attempts72h >= CB02.minSamples;
  const red = enough && i.approved72h * 100 < CB02.redBelowPct * i.attempts72h;
  const yellow = enough && i.approved72h * 100 < CB02.yellowBelowPct * i.attempts72h;
  const state: BreakerState = red ? 'RED' : yellow ? 'YELLOW' : 'GREEN';
  return {
    id: 'CB-02',
    state,
    tripFlags: [],
    metrics: {
      az_first_attempts_72h: i.attempts72h,
      az_first_attempts_approved_72h: i.approved72h,
      failing_bins: i.failingBins.slice(0, CB02.maxBinsListed),
    },
  };
}

// ---- CB-03: channel CAC ---------------------------------------------------------------------------------------------------------------------------------------
export const CB03 = {
  yellow: { cacUsd: 55, minSpendUsd: 250 },
  red: { cacUsd: 75, minSpendUsd: 500 },
} as const;

export interface ChannelWindow {
  readonly channel: string;
  /** Spend entered for the channel over 7 days / 14 days, and the paid customers attributed to it in the same windows. */
  readonly spendUsd7d: number;
  readonly customers7d: number;
  readonly spendUsd14d: number;
  readonly customers14d: number;
}

export interface Cb03Input {
  readonly channels: readonly ChannelWindow[];
}

/** CAC above a line with no customers at all is above any line: `spend > line * customers` holds for zero customers. */
const cacAbove = (spend: number, customers: number, lineUsd: number): boolean => spend > lineUsd * customers;

export function evaluateCb03(i: Cb03Input): BreakerEvaluation {
  const yellowChannels = i.channels
    .filter(
      (c) =>
        c.spendUsd7d >= CB03.yellow.minSpendUsd && cacAbove(c.spendUsd7d, c.customers7d, CB03.yellow.cacUsd),
    )
    .map((c) => c.channel);
  const redChannels = i.channels
    .filter(
      (c) =>
        c.spendUsd14d >= CB03.red.minSpendUsd && cacAbove(c.spendUsd14d, c.customers14d, CB03.red.cacUsd),
    )
    .map((c) => c.channel);
  const state: BreakerState = redChannels.length > 0 ? 'RED' : yellowChannels.length > 0 ? 'YELLOW' : 'GREEN';
  return {
    id: 'CB-03',
    state,
    tripFlags: state === 'RED' ? ['retarget_only_30pct'] : [],
    metrics: {
      channels_with_spend: i.channels.length,
      yellow_channels: yellowChannels,
      red_channels: redChannels,
    },
  };
}

// ---- CB-04: refund rate and Scenario A on one spec -----------------------------------------------------------------------------------------------------
export const CB04 = {
  minItems: 30,
  yellowRatePerMille: 20,
  redRatePerMille: 35,
  yellowScenarioA: 2,
  redScenarioA: 3,
} as const;

/** One program-season spec (a Wiki node of layer PROGRAM_SPEC, key `<program_id>:<season>`) and its 30-day signals. */
export interface SpecSignal {
  readonly nodeKey: string;
  readonly season: string;
  /** Items sold on the spec in the window, and how many of them were refunded in cash. */
  readonly items30d: number;
  readonly cashRefundedItems30d: number;
  /** Scenario A resolutions (distinct order items) on the spec in 30 d, per section 6 L172; NOT household-deduped. The paid-flag branch (distinct households) is a future `paidFlagHouseholds30d`. */
  readonly scenarioAEvents30d: number;
}

export function specState(s: SpecSignal): BreakerState {
  const rated = s.items30d >= CB04.minItems;
  if (
    (rated && s.cashRefundedItems30d * 1000 > CB04.redRatePerMille * s.items30d) ||
    s.scenarioAEvents30d >= CB04.redScenarioA
  )
    return 'RED';
  if (
    (rated && s.cashRefundedItems30d * 1000 > CB04.yellowRatePerMille * s.items30d) ||
    s.scenarioAEvents30d >= CB04.yellowScenarioA
  )
    return 'YELLOW';
  return 'GREEN';
}

export interface Cb04Input {
  readonly specs: readonly SpecSignal[];
}

export interface Cb04Evaluation extends BreakerEvaluation {
  /** The specs whose own signals are RED: each is quarantined through the curator inbox. */
  readonly redSpecs: readonly SpecSignal[];
}

export function evaluateCb04(i: Cb04Input): Cb04Evaluation {
  const states = i.specs.map((s) => ({ s, state: specState(s) }));
  const redSpecs = states.filter((x) => x.state === 'RED').map((x) => x.s);
  const yellowSpecs = states.filter((x) => x.state === 'YELLOW').map((x) => x.s);
  const items = i.specs.reduce((n, s) => n + s.items30d, 0);
  const refunded = i.specs.reduce((n, s) => n + s.cashRefundedItems30d, 0);
  const state: BreakerState = redSpecs.length > 0 ? 'RED' : yellowSpecs.length > 0 ? 'YELLOW' : 'GREEN';
  return {
    id: 'CB-04',
    state,
    tripFlags: [],
    redSpecs,
    metrics: {
      items_30d: items,
      cash_refunded_items_30d: refunded,
      red_specs: redSpecs.map((s) => s.nodeKey),
      yellow_specs: yellowSpecs.map((s) => s.nodeKey),
    },
  };
}

// ---- CB-04 paid-flag branch: paid households that call the same spec wrong ---------------------------------------------------------------------------------
/**
 * docs/11 R3 (L250) and section 9.2 (L368), plan ruling 5: at least 3 DISTINCT paid households flag `WRONG_WIKI_RULE` on the same `program_season_spec` within 14 days. A household is the
 * card fingerprint (the studio's reading of the doc's `phone_hmac + stripe_card_fingerprint`: the phone was dropped with SMS), so sybil cards from one family collapse to one signal.
 * The effect is a dual-pass Deep Verifier RE-AUDIT of the spec and a P1 ticket, NEVER a RED state and never a lock of its own: the lock stays with `specState` (refund rate, Scenario A)
 * or a human, exactly as the doc says. Free accounts have no weight here at all: only a household that paid is counted.
 */
export const CB04_PAID_FLAG = {
  reasonCode: 'WRONG_WIKI_RULE',
  /** The subjects a flag may be about: the blueprint of an application and a match result both resolve to ONE program-season spec. */
  subjectTypes: ['BLUEPRINT', 'MATCH_RESULT'],
  minHouseholds: 3,
  windowDays: 14,
} as const;

/** One spec and the number of distinct paid households that flagged it as wrong inside the window. */
export interface PaidFlagSignal {
  readonly nodeKey: string;
  readonly season: string;
  readonly households14d: number;
}

/** The specs that need the re-audit: exactly those at or above the household threshold (a pure filter; it moves no breaker state). */
export function paidFlagReaudits(signals: readonly PaidFlagSignal[]): readonly PaidFlagSignal[] {
  return signals
    .filter((s) => s.households14d >= CB04_PAID_FLAG.minHouseholds)
    .sort((a, b) => (a.nodeKey < b.nodeKey ? -1 : a.nodeKey > b.nodeKey ? 1 : 0));
}

// ---- CB-05: calendar-year retained gross per market -----------------------------------------------------------------------------------------------------
export const CB05 = {
  /** The pinned FX of the spec: USD per EUR. */
  usdPerEur: 1.08,
  az: { yellowUsd: 6_000, redUsd: 8_500 },
  ua: { yellowUah: 750_000, redUah: 900_000 },
  /** Markets whose live sale needs a registered `vat_tin.<ISO2>`. */
  registrationMarkets: ['KZ', 'GE', 'UZ'],
} as const;
export type RegistrationMarket = (typeof CB05.registrationMarkets)[number];

export interface Cb05Input {
  /** Calendar-year (UTC) retained gross in EUR cents: paid orders net of refunds; a FAILED order retains nothing. */
  readonly retainedGrossEurCents: { readonly AZ: number; readonly UA: number };
  /** The UAH per EUR rate, from configuration; `null` when none is configured (the UA line then cannot be measured and says so). */
  readonly uahPerEur: number | null;
  /** KZ / GE / UZ markets that have a live (paid or pending) order and no `vat_tin.<ISO2>` registration. */
  readonly marketsWithoutVatTin: readonly RegistrationMarket[];
}

export function evaluateCb05(i: Cb05Input): BreakerEvaluation {
  const azUsd = (i.retainedGrossEurCents.AZ / 100) * CB05.usdPerEur;
  const uaUah = i.uahPerEur === null ? null : (i.retainedGrossEurCents.UA / 100) * i.uahPerEur;
  const azRed = azUsd >= CB05.az.redUsd;
  const uaRed = uaUah !== null && uaUah >= CB05.ua.redUah;
  const missing = i.marketsWithoutVatTin.length > 0;
  const azYellow = azUsd >= CB05.az.yellowUsd;
  const uaYellow = uaUah !== null && uaUah >= CB05.ua.yellowUah;
  const state: BreakerState = azRed || uaRed || missing ? 'RED' : azYellow || uaYellow ? 'YELLOW' : 'GREEN';
  const flags = [
    ...(azRed ? ['market_block_az'] : []),
    ...(uaRed ? ['market_block_ua'] : []),
    ...i.marketsWithoutVatTin.map((m) => `market_block_${m.toLowerCase()}`),
  ];
  return {
    id: 'CB-05',
    state,
    tripFlags: state === 'RED' ? flags : [],
    metrics: {
      az_retained_gross_usd: Math.round(azUsd * 100) / 100,
      ua_retained_gross_uah: uaUah === null ? null : Math.round(uaUah),
      ua_fx_configured: i.uahPerEur !== null,
      // the board's word for the UA half: a half that cannot be measured is NOT_CONFIGURED, never GREEN
      ua_line: uaUah === null ? 'NOT_CONFIGURED' : uaRed ? 'RED' : uaYellow ? 'YELLOW' : 'GREEN',
      markets_without_vat_tin: i.marketsWithoutVatTin,
    },
  };
}

// ---- CB-06: non-inquiry chargebacks -----------------------------------------------------------------------------------------------------------------------
export const CB06 = {
  minOrders: 20,
  yellowRatePerMille: 3,
  redRatePerMille: 6,
  /** The absolute rule applies while the lifetime paid-order count is below this. */
  smallBookOrders: 300,
  yellowAbsolute: 1,
  redAbsolute: 2,
} as const;

export interface Cb06Input {
  readonly orders30d: number;
  /** Chargebacks (a dispute that left the inquiry stage: `chargeback_activated_at` set) on orders of the window. */
  readonly chargebacks30d: number;
  readonly paidOrdersLifetime: number;
}

export function evaluateCb06(i: Cb06Input): BreakerEvaluation {
  const rated = i.orders30d >= CB06.minOrders;
  const small = i.paidOrdersLifetime < CB06.smallBookOrders;
  const red =
    (rated && i.chargebacks30d * 1000 > CB06.redRatePerMille * i.orders30d) ||
    (small && i.chargebacks30d >= CB06.redAbsolute);
  const yellow =
    (rated && i.chargebacks30d * 1000 > CB06.yellowRatePerMille * i.orders30d) ||
    (small && i.chargebacks30d >= CB06.yellowAbsolute);
  const state: BreakerState = red ? 'RED' : yellow ? 'YELLOW' : 'GREEN';
  return {
    id: 'CB-06',
    state,
    tripFlags: state === 'RED' ? ['scale_pause'] : [],
    metrics: {
      orders_30d: i.orders30d,
      chargebacks_30d: i.chargebacks30d,
      paid_orders_lifetime: i.paidOrdersLifetime,
    },
  };
}

// ---- what a state asks of people -------------------------------------------------------------------------------------------------------------------------------
/**
 * The ticket a breaker state raises, `null` for none: CB-01, CB-04, CB-05 and CB-06 page a P0 at RED; CB-02 and CB-03 page a P1 from YELLOW (the spec names the page
 * of those two without a state, and a P1 on the early warning is the conservative reading). CB-04's P0 is the `WIKI_DISCREPANCY_LOCK` of the quarantine, raised with
 * its inbox row (`evaluateCb04` / `Wf15`), so it is not listed here.
 */
export function ticketPriority(id: BreakerId, state: BreakerState): 'P0' | 'P1' | null {
  if (state === 'GREEN') return null;
  switch (id) {
    case 'CB-01':
    case 'CB-05':
    case 'CB-06':
      return state === 'RED' ? 'P0' : null;
    case 'CB-02':
    case 'CB-03':
      return 'P1';
    case 'CB-04':
      return null;
  }
}

/** A page is due when the evaluated state is WORSE than the stored one: a steady state pages once, and a crash between the page and the record only repeats an idempotent ticket. */
export const isEscalation = (previous: BreakerState, next: BreakerState): boolean =>
  stateRank(next) > stateRank(previous);
