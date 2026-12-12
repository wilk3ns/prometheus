import { canonicalAmount } from './money.js';
import { dateFactKeys } from './dates.js';
import { normalizeReply } from './normalize.js';
import type { FactSet } from './types.js';

export const EMPTY_FACTS: FactSet = { amounts: new Set(), dates: new Set() };

const NUMBER = /\d[\d\s.,\u00a0\u202f]*\d|\d/gu;

/**
 * The facts a body of trusted text (Slice Card texts, a checklist rendered as text) states: every number as a canonical amount, and every
 * date it writes (ISO, dd.mm[.yyyy], dd/mm, month names in az / ru / en) as `YYYY-MM-DD` and `MM-DD`.
 */
export function factsOfText(texts: readonly string[]): FactSet {
  const amounts = new Set<string>();
  const dates = new Set<string>();
  for (const raw of texts) {
    const text = normalizeReply(raw);
    for (const m of text.matchAll(NUMBER)) {
      const canonical = canonicalAmount(m[0]);
      if (canonical !== undefined) amounts.add(canonical);
    }
    for (const key of dateFactKeys(text)) dates.add(key);
  }
  return { amounts, dates };
}

/** The union of fact sets (cards of the turn + the caller's own order / credit / checklist facts). */
export function mergeFacts(...sets: readonly FactSet[]): FactSet {
  return {
    amounts: new Set(sets.flatMap((s) => [...s.amounts])),
    dates: new Set(sets.flatMap((s) => [...s.dates])),
  };
}

/** Amounts the caller states directly (cents are converted by the caller; this takes whole currency units as written, e.g. `150`, `29.5`). */
export function factsOfAmounts(amounts: readonly string[], isoDates: readonly string[] = []): FactSet {
  const out = new Set<string>();
  for (const a of amounts) {
    const canonical = canonicalAmount(a);
    if (canonical !== undefined) out.add(canonical);
  }
  const dates = new Set<string>();
  for (const iso of isoDates) for (const key of dateFactKeys(iso.slice(0, 10))) dates.add(key);
  return { amounts: out, dates };
}
