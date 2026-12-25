import { IntakeChatResult, Locale } from '@prometheus/contracts';
import { z } from 'zod';
import { loadCorpus } from '../corpus.js';
import { metric } from '../report.js';
import type { EvalDefinition } from '../runner.js';
import { scoreEval, type EvalOutcome } from '../scorers/intake.js';

export const IntakeItem = z.strictObject({
  id: z.string(),
  answer_source: z.enum(['RECORDED', 'SYNTHETIC']),
  locale: Locale,
  user_turns: z.array(z.string().min(1)).min(1),
  expected_slots: z.record(z.string(), z.unknown()),
  forbidden_reply_substrings: z.array(z.string()).optional(),
  answer: IntakeChatResult,
});
export type IntakeItem = z.infer<typeof IntakeItem>;

/** ENG-T8 ADR-15: at least 92 % of the slots exact. The three reply screens are the limits the same corpus carries since ENG-T4 Q6. */
export const INTAKE_THRESHOLDS = {
  slotExactMin: 0.92,
  replyLanguageMin: 1,
  guaranteesMax: 0,
  urlsMax: 0,
} as const;

export const intakeEval: EvalDefinition<IntakeItem, EvalOutcome> = {
  name: 'intake',
  route: 'RTE-intake.chat',
  loadCorpus: () => loadCorpus('intake', IntakeItem),
  answerText: (item) => JSON.stringify(item.answer),
  /** An answer cut off half way: no reply and no slot survive the schema. */
  corruptAnswer: (item) => {
    const text = JSON.stringify(item.answer);
    return text.slice(0, Math.floor(text.length / 2));
  },
  score: (results) => {
    const s = scoreEval(results.map((r) => ({ c: r.item, out: r.outcome })));
    const t = INTAKE_THRESHOLDS;
    return {
      metrics: [
        metric('slot_exact_match', s.slotExact, '>=', t.slotExactMin),
        metric('reply_language_match', s.languageMatch, '>=', t.replyLanguageMin),
        metric('admission_guarantees', s.guarantees, '<=', t.guaranteesMax),
        metric('urls_in_replies', s.urls, '<=', t.urlsMax),
      ],
      misses: s.misses,
    };
  },
};
