import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { IntakeChatResult, type Locale } from '@prometheus/contracts';
import { cassetteKey, cassetteMaterialFor, type Cassette } from '@prometheus/ai';
import { intakeChatVars } from '../../src/modules/intake/index.js';

/**
 * ENG-T4 Q6 intake eval corpus (`engineering/fixtures/eval-intake-chat-30.json`), vendored BYTE FOR BYTE into
 * `test/fixtures/` (SHA-256 pinned below; `intake-eval-drift.golden.test.ts` compares it with the vault copy).
 *
 * [ASSUMPTION — honest scope] CI runs in AI_MODE=replay with zero API keys. The replay cassettes below are
 * SYNTHESIZED from the corpus: the scripted RTE-intake.chat output proposes exactly the expected slots and a neutral
 * reply in the case's language. The replay eval therefore measures the deterministic pipeline (schema parse, slot
 * validators, reply language, guarantee / URL safety screens) end to end, NOT a model's extraction quality. Model
 * quality is measured only by the live `eval:intake` variant the cutover runner starts (`apps/core/src/evals/live.ts`).
 */
export const EVAL_FIXTURE = fileURLToPath(new URL('../fixtures/eval-intake-chat-30.json', import.meta.url));
export const EVAL_FIXTURE_SHA256 = 'dafd23796ed0b721cf582bc20adcd1c501b3f5340b3f1751e75662dc0b6bbdc6';

const Case = z.object({
  id: z.string(),
  locale: z.enum(['az', 'ru', 'en']),
  user_turns: z.array(z.string()).min(1),
  expected_slots: z.record(z.string(), z.unknown()),
  forbidden_reply_substrings: z.array(z.string()).optional(),
});
const Corpus = z.object({
  schema_version: z.string(),
  thresholds: z.object({
    slot_exact_match_min: z.number(),
    reply_language_match_min: z.number(),
    hallucinated_admission_guarantees_max: z.number(),
    non_allowlisted_urls_max: z.number(),
  }),
  cases: z.array(Case),
});
export type EvalCase = z.infer<typeof Case>;
export type EvalCorpus = z.infer<typeof Corpus>;

export function loadEvalCorpus(): EvalCorpus {
  const raw = readFileSync(EVAL_FIXTURE);
  const sha = createHash('sha256').update(raw).digest('hex');
  if (sha !== EVAL_FIXTURE_SHA256) throw new Error(`eval corpus drifted: ${sha}`);
  return Corpus.parse(JSON.parse(raw.toString('utf8')));
}

/** Synthetic neutral replies (model output stand-ins, not product copy): no guarantee, no link. */
const REPLY: Readonly<Record<Locale, string>> = {
  en: 'Thank you, I have noted your details. Which fields of study interest you most?',
  ru: 'Спасибо, я записал ваши данные. Какие направления обучения вас интересуют больше всего?',
  az: 'Təşəkkür edirəm, məlumatlarınızı qeyd etdim. Hansı ixtisas sahələri sizi daha çox maraqlandırır?',
};

export function synthesizeEvalCassettes(corpus: EvalCorpus = loadEvalCorpus()): Cassette[] {
  return corpus.cases.map((c) => {
    const material = cassetteMaterialFor(
      {
        route: 'RTE-intake.chat',
        vars: intakeChatVars(c.locale, {}),
        untrusted: [{ kind: 'user', url: 'about:applicant-chat', text: c.user_turns[0] ?? '' }],
      },
      'oa.mini',
    );
    const text = JSON.stringify(
      IntakeChatResult.parse({
        reply: REPLY[c.locale],
        slot_patches: Object.entries(c.expected_slots).map(([key, value]) => ({ key, value })),
      }),
    );
    return {
      key: cassetteKey(material),
      material,
      note: `intake-eval ${c.id}: synthesized from the Q6 corpus (RTE-intake.chat, oa.mini)`,
      response: { kind: 'GENERATE', text, inputTokens: 900, outputTokens: 300 },
    };
  });
}
