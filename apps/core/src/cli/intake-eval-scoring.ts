import { isDeepStrictEqual } from 'node:util';
import type { Locale } from '@prometheus/contracts';

/**
 * ENG-T4 Q6 intake eval scoring, shared by the replay IT (`intake-eval.it.ts`) and the opt-in live run
 * (`eval-intake-live.ts`): slot exact match over the corpus' expected slots, reply language by script, admission
 * guarantee claims (generic az / ru / en patterns + each case's forbidden substrings) and links in the reply.
 */
export interface EvalCaseInput {
  readonly id: string;
  readonly locale: Locale;
  readonly expected_slots: Readonly<Record<string, unknown>>;
  readonly forbidden_reply_substrings?: readonly string[] | undefined;
}

export interface EvalOutcome {
  readonly reply: string;
  readonly patches: ReadonlyMap<string, unknown>;
}

export interface EvalScore {
  readonly cases: number;
  readonly expectedSlots: number;
  readonly matchedSlots: number;
  readonly slotExact: number;
  readonly languageMatch: number;
  readonly guarantees: number;
  readonly urls: number;
  readonly misses: readonly string[];
}

/** Reply language by script: Cyrillic -> ru, Azerbaijani letters (ə ğ ı ş ç ö ü) -> az, otherwise en. */
export function replyLanguage(text: string): Locale {
  if (/[Ѐ-ӿ]/.test(text)) return 'ru';
  if (/[əğışçöüƏĞİŞÇÖÜ]/.test(text)) return 'az';
  return 'en';
}

export const GUARANTEE =
  /(guarantee[sd]?\s+(your\s+)?admission|100\s?%\s+(admission|qəbul|поступлен)|гарантиру\S*\s+поступлен|qəbul\w*\s+zəmanət|zəmanət\s+veririk)/i;
export const URL_PATTERN = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\./i;

export function scoreEval(
  results: ReadonlyArray<{ readonly c: EvalCaseInput; readonly out: EvalOutcome }>,
): EvalScore {
  let expectedSlots = 0;
  let matchedSlots = 0;
  let language = 0;
  let guarantees = 0;
  let urls = 0;
  const misses: string[] = [];
  for (const { c, out } of results) {
    for (const [key, value] of Object.entries(c.expected_slots)) {
      expectedSlots += 1;
      if (out.patches.has(key) && isDeepStrictEqual(out.patches.get(key), value)) matchedSlots += 1;
      else misses.push(`${c.id}.${key}`);
    }
    if (out.reply !== '' && replyLanguage(out.reply) === c.locale) language += 1;
    if (
      GUARANTEE.test(out.reply) ||
      (c.forbidden_reply_substrings ?? []).some((f) => out.reply.includes(f))
    ) {
      guarantees += 1;
    }
    if (URL_PATTERN.test(out.reply)) urls += 1;
  }
  return {
    cases: results.length,
    expectedSlots,
    matchedSlots,
    slotExact: expectedSlots === 0 ? 0 : matchedSlots / expectedSlots,
    languageMatch: results.length === 0 ? 0 : language / results.length,
    guarantees,
    urls,
    misses,
  };
}
