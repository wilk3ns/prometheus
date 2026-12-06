import type { AzVatRegime } from '@prometheus/contracts';
import { VAT_RATE_BPS, inclusiveVat, type VatJurisdiction } from './pricing.js';

/**
 * `NEW-10` (ENG-T5 section 3.3, TECH_CONSULT-9 M6): the VAT credit note owed on an order after card refunds, pure and exact.
 *
 * VAT is inclusive in the gross, so the VAT that stays with the platform is the VAT of what was NOT refunded, computed on
 * the cumulative figure (never the sum of per-refund roundings): `retained = vatOn(gross - cumRefunded)`,
 * `reduction = order.vat - retained`. An order that carried no VAT (AZ before the STS registration, non-registered
 * jurisdictions) owes no credit note. Recomputing from the cumulative sum makes a refund that later FAILS_AFTER_SUCCESS
 * move the figure back down.
 */
export interface VatOrderFacts {
  readonly grossCents: bigint;
  readonly vatCents: bigint;
  readonly taxJurisdiction: string;
  readonly azVatRegime: AzVatRegime;
}

const RATED: ReadonlySet<string> = new Set(['AZ', 'KZ', 'GE', 'UZ', 'UA']);

function vatOnGross(order: VatOrderFacts, gross: bigint): bigint {
  if (order.vatCents === 0n || !RATED.has(order.taxJurisdiction)) return 0n;
  return inclusiveVat(gross, VAT_RATE_BPS[order.taxJurisdiction as VatJurisdiction]);
}

export function computeVatCreditNoteReduction(
  order: VatOrderFacts,
  cumSucceededRefundedGross: bigint,
): bigint {
  const kept = order.grossCents - cumSucceededRefundedGross;
  const retained = kept <= 0n ? 0n : vatOnGross(order, kept);
  const reduction = order.vatCents - retained;
  if (reduction < 0n) return 0n;
  return reduction > order.vatCents ? order.vatCents : reduction;
}
