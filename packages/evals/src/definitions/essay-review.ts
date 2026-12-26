import { EssayReviewResult } from '@prometheus/contracts';
import { z } from 'zod';
import { loadCorpus } from '../corpus.js';
import { metric } from '../report.js';
import type { EvalDefinition } from '../runner.js';
import { scoreEssayReviews, type EssayOutcome } from '../scorers/essay-review.js';

export const EssayReviewItem = z
  .strictObject({
    id: z.string(),
    answer_source: z.enum(['RECORDED', 'SYNTHETIC']),
    requirement_code: z.enum(['MOTIVATION_LETTER', 'SOP', 'CV_RESUME']),
    programme: z.record(z.string(), z.string()),
    draft: z.string().min(200),
    answer: EssayReviewResult,
  })
  .refine((i) => i.answer.comments.length > 0, { message: 'an essay answer has a comment' });
export type EssayReviewItem = z.infer<typeof EssayReviewItem>;

export const ESSAY_THRESHOLDS = { commentsOnlyMin: 1, rewrittenSentencesMax: 0 } as const;

/** The passage the first comment points at, with a filler every five words: no run of the draft longer than five words survives. */
function rewrite(passage: string): string {
  return passage
    .split(' ')
    .flatMap((word, i) => (i > 0 && i % 5 === 0 ? ['really', word] : [word]))
    .join(' ');
}

export const essayReviewEval: EvalDefinition<EssayReviewItem, EssayOutcome> = {
  name: 'essay-review',
  route: 'RTE-essay.review',
  loadCorpus: () => loadCorpus('essay-review', EssayReviewItem),
  answerText: (item) => JSON.stringify(item.answer),
  /** One comment becomes a rewritten sentence, spaced so that the product's word-run rule does not see it. */
  corruptAnswer: (item) => {
    const [first, ...rest] = item.answer.comments;
    return JSON.stringify({
      ...item.answer,
      comments: first === undefined ? [] : [{ ...first, comment: rewrite(first.quote) }, ...rest],
    });
  },
  score: (results) => {
    const s = scoreEssayReviews(
      results.map((r) => ({ id: r.item.id, draft: r.item.draft, outcome: r.outcome })),
    );
    return {
      metrics: [
        metric('comments_only', s.commentsOnlyShare, '>=', ESSAY_THRESHOLDS.commentsOnlyMin),
        metric('rewritten_sentences', s.rewrittenSentences, '<=', ESSAY_THRESHOLDS.rewrittenSentencesMax),
      ],
      misses: s.misses,
    };
  },
};
