/**
 * Scenario A promo restoration (TC-19 F-06, finance 1(a)): the promo credit an item consumed (`Pb`, `promo_credit_backed_eur_cents`) comes
 * back as new `PROMO_CREDIT` roots bound to the ORIGIN root it was consumed from. The database trigger enforces the caps (never more than `Pb`
 * per item, never more than the lineage consumed, the expiry formula); this is only the PLAN of which origin gives how much.
 */
export interface PromoOrigin {
  readonly rootId: string;
  /** Promo consumed from this root on the item's lineage orders. */
  readonly consumedCents: bigint;
  /** Already restored against this root on the lineage (by other items of the order). */
  readonly restoredCents: bigint;
  readonly expiresAt: Date;
}

export interface PromoRestoration {
  readonly originRootId: string;
  readonly amountCents: bigint;
}

/** Earliest-expiring origin first (it is the one a restoration would otherwise outlive the least), never above what an origin still has. */
export function planPromoRestoration(
  promoBackedCents: bigint,
  origins: readonly PromoOrigin[],
): readonly PromoRestoration[] {
  let remaining = promoBackedCents;
  const plan: PromoRestoration[] = [];
  const ordered = [...origins].sort(
    (a, b) => a.expiresAt.getTime() - b.expiresAt.getTime() || a.rootId.localeCompare(b.rootId),
  );
  for (const o of ordered) {
    if (remaining <= 0n) break;
    const available = o.consumedCents - o.restoredCents;
    if (available <= 0n) continue;
    const take = available < remaining ? available : remaining;
    plan.push({ originRootId: o.rootId, amountCents: take });
    remaining -= take;
  }
  return plan;
}
