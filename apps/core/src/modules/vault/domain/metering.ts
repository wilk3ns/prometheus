/**
 * Spend caps of the two model subsystems of the vault (ENG-T5 5.2, 5.3, TECH_CONSULT-9 M10). The caps are COUNTS of metering
 * markers (`vault.metered_call`), counted under one advisory lock per applicant: at the per-call cost cap of each route the
 * count is also the money bound ($0.50 per paid applicant per season = 20 documents at $0.025 or 25 reviews at $0.020).
 */
export const DOC_VLM_PER_SLOT_GROUP = 5;
export const DOC_VLM_COST_CAP_USD = 0.025;
export const ESSAY_PER_APPLICATION = 8;
export const ESSAY_COST_CAP_USD = 0.02;
export const SEASONAL_CAP_USD = 0.5;
/** floor(0.50 / 0.025) = 20 vision calls per applicant and season. */
export const DOC_VLM_PER_APPLICANT = Math.floor(SEASONAL_CAP_USD / DOC_VLM_COST_CAP_USD + 1e-9);
/** floor(0.50 / 0.020) = 25 essay reviews per applicant and season. */
export const ESSAY_PER_APPLICANT = Math.floor(SEASONAL_CAP_USD / ESSAY_COST_CAP_USD + 1e-9);

export type MeterVerdict =
  | 'OK'
  | 'ALREADY_METERED'
  | 'SLOT_CAP'
  | 'APPLICATION_CAP'
  | 'APPLICANT_CAP'
  /** An unreleased attempt of the same essay draft is running (essay review only). */
  | 'IN_FLIGHT';

export interface MeterCounts {
  readonly slot: number;
  readonly application: number;
  readonly applicant: number;
  /** The marker of this very call already exists (a replayed step). */
  readonly already: boolean;
}

/** The pure decision over counts read under the lock. A replay of a metered call is never refused. */
export function decideMeter(subsystem: 'DOC_VLM' | 'ESSAY_REVIEW', c: MeterCounts): MeterVerdict {
  if (c.already) return 'ALREADY_METERED';
  if (subsystem === 'DOC_VLM') {
    if (c.slot >= DOC_VLM_PER_SLOT_GROUP) return 'SLOT_CAP';
    if (c.applicant >= DOC_VLM_PER_APPLICANT) return 'APPLICANT_CAP';
    return 'OK';
  }
  if (c.application >= ESSAY_PER_APPLICATION) return 'APPLICATION_CAP';
  if (c.applicant >= ESSAY_PER_APPLICANT) return 'APPLICANT_CAP';
  return 'OK';
}
