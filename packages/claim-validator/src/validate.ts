import { findDenylistFindings } from './denylist.js';
import { findDateFindings } from './dates.js';
import { findMoneyFindings, withoutAmounts } from './money.js';
import { hasForeignDigit, normalizeReply } from './normalize.js';
import { findUrlFindings } from './urls.js';
import type { Finding, ReplyVerdict, ValidateContext } from './types.js';

/**
 * Judges one model reply (TC-19 F-13). Every detector runs over the same normalised text; the verdict carries every finding, never an echo of
 * the reply. `INTAKE` mode ignores the facts (there are none): any amount, date or non-allowlisted link is a finding, and it is not repairable.
 */
export function validateReply(text: string, ctx: ValidateContext): ReplyVerdict {
  const entail = ctx.mode === 'COUNSELOR';
  const normalized = normalizeReply(text);
  const findings: Finding[] = [
    ...findUrlFindings(normalized, ctx.allowHosts, ctx.denyHosts),
    ...findMoneyFindings(normalized, ctx.facts.amounts, entail),
    ...findDateFindings(withoutAmounts(normalized), ctx.facts.dates, entail),
    ...findDenylistFindings(normalized),
    // a decimal digit the folding does not read is a figure nobody checked: fail closed
    ...(hasForeignDigit(normalized) ? [{ kind: 'MONEY' as const, code: 'UNREADABLE_DIGIT' }] : []),
  ];
  return findings.length === 0 ? { ok: true } : { ok: false, findings, repairable: entail };
}
