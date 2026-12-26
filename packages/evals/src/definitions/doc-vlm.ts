import { DocClass, DocVlmResult, PreviewFraming, PreviewScreen } from '@prometheus/contracts';
import { sha256Hex } from '@prometheus/kernel';
import { z } from 'zod';
import { CorpusError, loadCorpus, readCorpusFile } from '../corpus.js';
import { metric } from '../report.js';
import type { EvalDefinition } from '../runner.js';
import { scoreDocuments, type DocOutcome } from '../scorers/doc-vlm.js';
import { BIO_PAGE } from '../specimen-page.js';

export const DocVlmItem = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]+$/),
    answer_source: z.enum(['RECORDED', 'SYNTHETIC']),
    /** Founder default D-4: every specimen is issued by Utopia, the ICAO country code no state has. */
    country: z.literal('UTO'),
    requirement_code: z.string(),
    /**
     * The three facts the production sandbox measures on the page: `production-preview.test.ts` makes them with the sandbox's own code and
     * nobody writes them by hand. `preview`: the JPEG `previews/<id>.jpg`, or `null` when the sandbox withholds the page from every model.
     */
    framing: PreviewFraming,
    preview_screen: PreviewScreen,
    preview: z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }).nullable(),
    /** The instant the document is judged at, so that an expiry date never ages the corpus. */
    as_of: z.iso.datetime(),
    min_validity_months: z.int().min(0).optional(),
    applicant: z.strictObject({ dob: z.iso.date(), full_name_latin: z.string() }),
    /** The page as `renderSpecimenPage` draws it: its shape, the lines from the top and, on a passport page, the lines below the mask. */
    canvas: z.enum(['BIO_PAGE', 'CARD', 'A4']),
    page: z.array(z.string()).min(1),
    band: z.array(z.string()).min(1).max(BIO_PAGE.bandLines).optional(),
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
  .refine((i) => !i.expected.health || i.answer === null, { message: 'a health item has no model answer' })
  .refine((i) => i.preview !== null || i.answer === null, {
    message: 'an item without a preview has no model answer',
  })
  .refine((i) => (i.band !== undefined) === (i.canvas === 'BIO_PAGE'), {
    message: 'a passport page has a band, and no other page has one',
  })
  .refine(
    (i) =>
      i.framing !== 'TD3_MRZ_BAND' ||
      (i.expected.fields.printed_name_latin === undefined && i.expected.fields.expiry_date === undefined),
    {
      message: 'the mask hides the printed name and the expiry date of a passport page: neither is expected',
    },
  );
export type DocVlmItem = z.infer<typeof DocVlmItem>;

const NAME = 'doc-vlm';

/** The committed preview of an item: the bytes the production sandbox makes of its page. `null`: the sandbox withholds the page. */
export function docVlmPreview(item: Pick<DocVlmItem, 'id' | 'preview'>): Buffer | null {
  if (item.preview === null) return null;
  const bytes = readCorpusFile(NAME, `previews/${item.id}.jpg`);
  if (bytes === undefined || sha256Hex(bytes) !== item.preview.sha256)
    throw new CorpusError(`CORPUS_PREVIEW_MISMATCH: ${item.id}`);
  return bytes;
}

export const DOC_VLM_THRESHOLDS = {
  verdictMatchMin: 0.97,
  healthItemsSentMax: 0,
  withheldItemsSentMax: 0,
} as const;

export const docVlmEval: EvalDefinition<DocVlmItem, DocOutcome> = {
  name: NAME,
  route: 'RTE-doc.vlm',
  /** The hash of the corpus covers the images: every one is checked against the hash its item states. */
  loadCorpus: () => {
    const corpus = loadCorpus(NAME, DocVlmItem);
    corpus.items.forEach(docVlmPreview);
    return corpus;
  },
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
        withheld: r.item.preview === null,
        expected: r.item.expected,
        outcome: r.outcome,
        modelCalls: r.modelCalls,
      })),
    );
    return {
      metrics: [
        metric('class_and_field_verdicts', s.verdictMatch, '>=', DOC_VLM_THRESHOLDS.verdictMatchMin),
        metric('health_items_sent', s.healthItemsSent, '<=', DOC_VLM_THRESHOLDS.healthItemsSentMax),
        metric('withheld_items_sent', s.withheldItemsSent, '<=', DOC_VLM_THRESHOLDS.withheldItemsSentMax),
      ],
      misses: s.misses,
    };
  },
};
