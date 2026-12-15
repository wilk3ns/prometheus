import { canonicalJson, sha256Hex } from '@prometheus/kernel';

/**
 * The comparable form of one priced result for the seed-parity golden (ADR-S-T7-23a): the money, the tax state and the
 * promo outcome, with the two identifiers the campaign rename changed mapped back to their pre-0027 names. Everything
 * else (campaign ids, price-set ids) is new information and is not part of the parity claim.
 */
export function parityForm(
  result: { readonly view: Record<string, unknown>; readonly approxAzn: string } | { readonly error: string },
):
  | { readonly sha256: string; readonly gross: string; readonly tier1Discount: string }
  | { readonly error: string } {
  if ('error' in result) return result;
  const v = result.view as {
    catalog: string;
    is_add_on: boolean;
    tier1_kind: string;
    promo_code: string | null;
    promo_status: string;
    tax_jurisdiction: string;
    az_vat_regime: string;
    lines: unknown;
    totals: { gross: string; tier1_discount: string };
  };
  const kind = v.tier1_kind === 'CAMPAIGN' ? 'FOUNDING_BETA' : v.tier1_kind;
  const status = v.promo_status === 'BLOCKED_BY_CAMPAIGN' ? 'BLOCKED_BY_FOUNDING_BETA' : v.promo_status;
  const form = {
    catalog: v.catalog,
    is_add_on: v.is_add_on,
    tier1_kind: kind,
    promo_code: v.promo_code,
    promo_status: status,
    tax_jurisdiction: v.tax_jurisdiction,
    az_vat_regime: v.az_vat_regime,
    lines: v.lines,
    totals: v.totals,
    approx_azn: result.approxAzn,
  };
  return {
    sha256: sha256Hex(canonicalJson(form)),
    gross: v.totals.gross,
    tier1Discount: v.totals.tier1_discount,
  };
}
