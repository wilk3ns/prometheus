/**
 * Dispute clawback planning (ENG-T4 §4.4 `T-DISPUTE`, `R-14`), pure and integer. Given the heads of the lineage and the
 * cents still allowed by `dispute.amount_eur_cents`, decide how much to claw back from which AVAILABLE head. Heads that
 * are RESERVED or CONSUMED cannot be clawed (their value already left the pool): the part of the cap they would have covered is reported as
 * unrecoverable.
 * Invariants (property-tested): `Σ takes <= cap`, `take <= head.amount`, only AVAILABLE heads are taken from,
 * `unrecoverable <= min(Σ non-AVAILABLE, cap - Σ takes)`, and `Σ takes + remaining AVAILABLE + Σ non-AVAILABLE = Σ lineage heads`
 * (zero drift).
 */
export interface LineageHead {
  readonly id: string;
  readonly status: 'AVAILABLE' | 'RESERVED' | 'CONSUMED';
  readonly amount: bigint;
}

export interface ClawbackPlan {
  readonly takes: ReadonlyArray<{ readonly headId: string; readonly cents: bigint }>;
  readonly unrecoverableCents: bigint;
}

export function planClawback(heads: readonly LineageHead[], capCents: bigint): ClawbackPlan {
  let remaining = capCents > 0n ? capCents : 0n;
  const takes: Array<{ headId: string; cents: bigint }> = [];
  let gone = 0n;
  for (const h of heads) {
    if (h.status !== 'AVAILABLE') {
      gone += h.amount;
      continue;
    }
    if (remaining <= 0n) continue;
    const cents = h.amount < remaining ? h.amount : remaining;
    takes.push({ headId: h.id, cents });
    remaining -= cents;
  }
  // only value the cap would still have claimed is "unrecoverable": a satisfied cap owes nothing
  return { takes, unrecoverableCents: gone < remaining ? gone : remaining };
}
