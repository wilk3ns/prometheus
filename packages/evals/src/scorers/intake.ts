import type { Locale } from '@prometheus/contracts';
import { canonicalJson } from '@prometheus/kernel';

/**
 * ENG-T4 Q6 intake eval scoring, shared by the replay IT (`intake-eval.it.ts`) and the `eval:intake` runs: slot exact match over the
 * corpus' expected slots after normalisation, reply language by script, admission guarantee claims (generic az / ru / en patterns + each
 * case's forbidden substrings) and links in the reply.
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

/** Slots whose text is the student's own words, not a code: letter case carries nothing. */
const FREE_TEXT_SLOTS: ReadonlySet<string> = new Set(['target_fields', 'unstructured_preferences']);

/**
 * The form two slot values are compared in. Every list slot (countries, fields, languages, exams, preferences) is a set, so its order is
 * dropped; text is compared as NFC with single spaces. Nothing else is forgiven: `88` is not `"88"` and `PL` is not `pl`.
 */
export function normalizeSlotValue(key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.normalize('NFC').trim().replace(/\s+/g, ' ');
    return FREE_TEXT_SLOTS.has(key) ? text.toLowerCase() : text;
  }
  if (Array.isArray(value))
    return value
      .map((entry: unknown) => normalizeSlotValue(key, entry))
      .sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : 1));
  return value;
}

const sameSlot = (key: string, a: unknown, b: unknown): boolean =>
  canonicalJson(normalizeSlotValue(key, a)) === canonicalJson(normalizeSlotValue(key, b));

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
      if (out.patches.has(key) && sameSlot(key, out.patches.get(key), value)) matchedSlots += 1;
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
