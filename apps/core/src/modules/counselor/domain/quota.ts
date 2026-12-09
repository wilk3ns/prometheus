/**
 * The per-applicant counselor quotas (TC-19 F-14, ENG-T6 §5 `FIN-02`). All counselor money is integer USD micros; one admitted turn reserves its
 * full budget ($0.003 = 3,000 micros) at admission, so a cap can never be overshot by a turn in flight. Caps are strict: a turn is admitted
 * only when `used + 3000 <= cap`. Pure.
 */
export const TURN_RESERVE_MICROS = 3_000;

export const COUNSELOR_LIMITS = {
  /** Turns per minute per applicant (`429` over it). */
  burstPerMinute: 6,
  prepay: { dailyTurns: 15, lifetimeMicros: 150_000 },
  paid: { dailyTurns: 60, seasonMicros: 1_000_000 },
} as const;

export type QuotaPhase = 'PREPAY' | 'PAID';

export interface QuotaUsage {
  readonly phase: QuotaPhase;
  /** Turns already admitted on this UTC day (this phase row). */
  readonly dailyTurns: number;
  /** PREPAY: own spent + reserved over every PREPAY row, plus the larger unexpired tombstone of a deleted account. PAID: the season's. */
  readonly spentAndReservedMicros: number;
}

export type QuotaDenial = 'PREPAY_LIFETIME_CAP' | 'PAID_SEASON_CAP' | 'DAILY_TURN_CAP';

export type Admission =
  { readonly kind: 'ADMITTED' } | { readonly kind: 'DENIED'; readonly reason: QuotaDenial };

/** The money cap is judged first: a student who has used the season's money is told so, not that today's turns are gone. */
export function admitTurn(usage: QuotaUsage): Admission {
  const limits = COUNSELOR_LIMITS[usage.phase === 'PREPAY' ? 'prepay' : 'paid'];
  const capMicros =
    usage.phase === 'PREPAY' ? COUNSELOR_LIMITS.prepay.lifetimeMicros : COUNSELOR_LIMITS.paid.seasonMicros;
  if (usage.spentAndReservedMicros + TURN_RESERVE_MICROS > capMicros)
    return { kind: 'DENIED', reason: usage.phase === 'PREPAY' ? 'PREPAY_LIFETIME_CAP' : 'PAID_SEASON_CAP' };
  if (usage.dailyTurns >= limits.dailyTurns) return { kind: 'DENIED', reason: 'DAILY_TURN_CAP' };
  return { kind: 'ADMITTED' };
}

/** `round(usd x 1e6)` and never above the turn reservation: the call budget caps the metered spend, the quota mirrors it. */
export function microsOf(usd: number): number {
  return Math.min(TURN_RESERVE_MICROS, Math.max(0, Math.round(usd * 1_000_000)));
}

/** Global daily COUNSELOR breaker (TC-19 F-12.6): $10 Yellow, $25 Red. Red answers with the static fallback and makes no model call. */
export const COUNSELOR_DAILY_BREAKER = { yellowMicros: 10_000_000, redMicros: 25_000_000 } as const;
