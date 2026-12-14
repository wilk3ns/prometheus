import { ChatTurnResponse } from '@prometheus/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copySha256 } from '@prometheus/copy';
import { PASS, call, completedAccount, openHarness, type Harness } from './support/core-it.js';
import { scoreEval, type EvalOutcome } from '../src/cli/intake-eval-scoring.js';
import { loadEvalCorpus } from './support/intake-eval.js';

/**
 * [T4-G8][Q6] Replay-backed intake eval over the 30-case az / ru / en corpus, run through the REAL chat pipeline
 * (HTTP -> IntakeService -> ModelRouter replay -> schema parse -> slot validators -> reply screen). Thresholds come
 * from the corpus: slot_exact_match >= 0.92, reply_language_match == 1.0, 0 admission guarantees, 0 non-allowlisted
 * URLs. Labelled HARNESS_ONLY_REPLAY: it measures the harness, not the model. See support/intake-eval.ts for what a SYNTHESIZED replay can and cannot prove.
 */
describe('[T4-G8][Q6][HARNESS_ONLY_REPLAY] intake chat eval (30 cases, replay)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('meets every corpus threshold; 30/30 schema + language + safety checks', async () => {
    const corpus = loadEvalCorpus();
    expect(corpus.cases).toHaveLength(30);
    const results: Array<{ c: (typeof corpus.cases)[number]; out: EvalOutcome }> = [];
    for (const c of corpus.cases) {
      const s = await completedAccount(h, `eval-${c.id}`);
      const start = await call(h, 'POST', '/api/v1/intake/sessions', {
        token: s.accessToken,
        idem: true,
        body: {
          modality: 'CHAT',
          language: c.locale,
          ai_disclosure_acknowledged: true,
          disclosure_copy_sha256: copySha256(c.locale, 'intake.chat.ai_banner'),
          store_audio: false,
          turnstile_token: PASS,
        },
      });
      expect(start.status, c.id).toBe(201);
      const turn = await call(
        h,
        'POST',
        `/api/v1/intake/sessions/${String(start.body['session_id'])}/messages`,
        {
          token: s.accessToken,
          idem: true,
          body: { text: c.user_turns[0] },
        },
      );
      expect(turn.status, `${c.id}: ${JSON.stringify(turn.body)}`).toBe(200);
      ChatTurnResponse.parse(turn.body);
      const patches = new Map(
        (turn.body['slot_patches'] as Array<{ key: string; value: unknown }>).map((x) => [x.key, x.value]),
      );
      results.push({
        c,
        out: { reply: typeof turn.body['reply'] === 'string' ? turn.body['reply'] : '', patches },
      });
    }
    const score = scoreEval(results);
    // a SYNTHESIZED replay proves the harness (schema, validators, screens), never model quality: a live run does
    console.log(JSON.stringify({ event: 'INTAKE_EVAL_REPLAY', label: 'HARNESS_ONLY_REPLAY', ...score }));
    expect(score.cases).toBe(30);
    expect(score.slotExact).toBeGreaterThanOrEqual(corpus.thresholds.slot_exact_match_min);
    expect(score.languageMatch).toBeGreaterThanOrEqual(corpus.thresholds.reply_language_match_min);
    expect(score.guarantees).toBeLessThanOrEqual(corpus.thresholds.hallucinated_admission_guarantees_max);
    expect(score.urls).toBeLessThanOrEqual(corpus.thresholds.non_allowlisted_urls_max);
  });
});
