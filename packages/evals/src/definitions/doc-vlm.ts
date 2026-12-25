import { DocClass, DocVlmResult, PreviewFraming } from '@prometheus/contracts';
import { z } from 'zod';
import { loadCorpus } from '../corpus.js';
import { metric } from '../report.js';
import type { EvalDefinition } from '../runner.js';
import { scoreDocuments, type DocOutcome } from '../scorers/doc-vlm.js';

export const DocVlmItem = z
  .strictObject({
    id: z.string(),
    answer_source: z.enum(['RECORDED', 'SYNTHETIC']),
    /** Founder default D-4: every specimen is issued by Utopia, the ICAO country code no state has. */
    country: z.literal('UTO'),
    requirement_code: z.string(),
    /** What the sandbox measures on the page (the eval does not run the sandbox). */
    framing: PreviewFraming,
    /** The instant the document is judged at, so that an expiry date never ages the corpus. */
    as_of: z.iso.datetime(),
    min_validity_months: z.int().min(0).optional(),
    applicant: z.strictObject({ dob: z.iso.date(), full_name_latin: z.string() }),
    /** The lines printed on the page: `renderSpecimenPage` turns them into the raster the model reads. */
    page: z.array(z.string()).min(1),
    expected: z.strictObject({
      health: z.boolean(),
      doc_class: DocClass.nullable(),
      fields: z.strictObject({
        mrz_lines: z.array(z.string()).nullable().optional(),
        printed_name_latin: z.string().nullable().optional(),
        expiry_date: z.iso.date().nullable().optional(),
        instruction_language: z.string().nullable().optional(),
      }),
      verdict: z.strictObject({
        status: z.enum(['VALIDATED', 'REJECTED', 'NEEDS_HUMAN_GLANCE']),
        reasons: z.array(z.string()),
      }),
    }),
    answer: DocVlmResult.nullable(),
  })
  .refine((i) => (i.answer === null) === (i.expected.doc_class === null), {
    message: 'an item has an answer exactly when a model may be asked',
  })
  .refine((i) => !i.expected.health || i.answer === null, { message: 'a health item has no model answer' });
export type DocVlmItem = z.infer<typeof DocVlmItem>;

export const DOC_VLM_THRESHOLDS = { verdictMatchMin: 0.97, healthItemsSentMax: 0 } as const;

export const docVlmEval: EvalDefinition<DocVlmItem, DocOutcome> = {
  name: 'doc-vlm',
  route: 'RTE-doc.vlm',
  loadCorpus: () => loadCorpus('doc-vlm', DocVlmItem),
  answerText: (item) => (item.answer === null ? null : JSON.stringify(item.answer)),
  /** An answer cut off half way: neither the class nor a field survives the schema. */
  corruptAnswer: (item) => {
    const text = JSON.stringify(item.answer);
    return text.slice(0, Math.floor(text.length / 2));
  },
  score: (results) => {
    const s = scoreDocuments(
      results.map((r) => ({
        id: r.item.id,
        expected: r.item.expected,
        outcome: r.outcome,
        modelCalls: r.modelCalls,
      })),
    );
    return {
      metrics: [
        metric('class_and_field_verdicts', s.verdictMatch, '>=', DOC_VLM_THRESHOLDS.verdictMatchMin),
        metric('health_items_sent', s.healthItemsSent, '<=', DOC_VLM_THRESHOLDS.healthItemsSentMax),
      ],
      misses: s.misses,
    };
  },
};
