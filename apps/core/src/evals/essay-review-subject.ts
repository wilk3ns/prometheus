import { sanitizeUntrusted } from '@prometheus/ai';
import { ApiError, type EssayReviewResult } from '@prometheus/contracts';
import type { EssayOutcome, EssayReviewItem, EvalSubject } from '@prometheus/evals';
import type { IdGen } from '@prometheus/kernel';
import {
  EssayService,
  RouterEssayModel,
  validateEssayReview,
  type EssayModelPort,
  type EssayStore,
} from '../modules/vault/index.js';

/** One review through the real `EssayService`; the store keeps nothing, and what the model wrote is kept beside what the service would show. */
export const essayReviewSubject = (ids: IdGen): EvalSubject<EssayReviewItem, EssayOutcome> => ({
  callInput: (item) => ({
    vars: { programme: item.programme },
    untrusted: [{ kind: 'pdf', url: 'draft', text: sanitizeUntrusted(item.draft) }],
  }),
  async run(item, router) {
    let raw: EssayReviewResult | undefined;
    const real = new RouterEssayModel(router);
    const model: EssayModelPort = {
      review: async (args) => {
        const out = await real.review(args);
        if (out.kind === 'RESULT') raw = out.result;
        return out;
      },
    };
    const store: EssayStore = {
      subject: (applicantId, _documentId, applicationId) =>
        Promise.resolve({
          documentType: item.requirement_code,
          status: 'VALIDATED',
          extractedText: item.draft,
          applicantId,
          applicationId,
          programme: item.programme,
        }),
      existing: () => Promise.resolve(undefined),
      meter: () => Promise.resolve('OK'),
      release: () => Promise.resolve(),
      save: (review) =>
        Promise.resolve({
          id: review.id,
          document_id: review.documentId,
          application_id: review.applicationId,
          comments: [...review.comments],
          overall: [...review.overall],
          created_at: new Date(0).toISOString(),
        }),
      get: () => Promise.resolve(undefined),
    };
    const service = new EssayService({
      store,
      model,
      enabled: true,
      ids,
      normalize: sanitizeUntrusted,
      log: (event) => console.warn(JSON.stringify({ ...event, eval: 'essay-review', item: item.id })),
    });
    const shown = await service.review(ids.next(), ids.next(), ids.next()).then(
      ({ view }) => view.comments.length,
      (error: unknown) => {
        // the product answers "no review" (the model was unavailable, or its answer failed the validators): scored as such, never hidden
        if (error instanceof ApiError && error.code === 'SERVICE_UNAVAILABLE') return 0;
        throw error;
      },
    );
    if (raw === undefined) return { written: null, shown, droppedAsRewrite: 0 };
    const { dropped } = validateEssayReview(
      sanitizeUntrusted(item.draft),
      JSON.stringify(item.programme),
      raw,
    );
    return {
      written: [...raw.comments.map((c) => c.comment), ...raw.overall],
      shown,
      droppedAsRewrite: dropped.filter((d) => d.reason === 'REWRITTEN_PASSAGE').length,
    };
  },
});
