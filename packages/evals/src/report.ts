import { z } from 'zod';

/**
 * One eval run as JSON. `run`, `answers` and `accuracy` exist so that an offline run can never be read as measured accuracy: an offline
 * run replays the answers committed with the corpus, so it proves the pipeline and the thresholds, never a model, and the schema refuses
 * a report that says otherwise.
 */
export const EVAL_REPORT_SCHEMA = 'prometheus.eval-report/1';

export const EvalMetric = z.strictObject({
  name: z.string(),
  value: z.number(),
  op: z.enum(['>=', '<=']),
  threshold: z.number(),
  pass: z.boolean(),
});
export type EvalMetric = z.infer<typeof EvalMetric>;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const EvalReport = z
  .strictObject({
    schema: z.literal(EVAL_REPORT_SCHEMA),
    eval: z.string(),
    run: z.enum(['OFFLINE', 'LIVE']),
    answers: z.enum(['RECORDED', 'SYNTHETIC']),
    accuracy: z.enum(['MEASURED', 'NOT_MEASURED']),
    generated_at: z.iso.datetime(),
    corpus: z.strictObject({ name: z.string(), sha256: Sha256, items: z.int().min(1) }),
    prompt: z.strictObject({ id: z.string(), version: z.string(), sha256: Sha256 }),
    /** Every model that was asked, `replay:<model>` when a cassette stood in for it. */
    model_ids: z.array(z.string()).min(1),
    /** Items whose answer was corrupted on purpose (a failing control): such a report is never evidence. */
    corrupted_items: z.array(z.string()),
    metrics: z.array(EvalMetric).min(1),
    /** Item ids and codes only, never what a document or an essay says. */
    misses: z.array(z.string()),
    pass: z.boolean(),
  })
  .refine((r) => (r.run === 'LIVE') === (r.accuracy === 'MEASURED'), {
    message: 'only a live run measures accuracy',
  })
  .refine((r) => r.run === 'OFFLINE' || r.answers === 'RECORDED', {
    message: 'a live run scores the answers the model gave',
  })
  .refine((r) => r.run === 'OFFLINE' || r.model_ids.every((id) => !id.startsWith('replay:')), {
    message: 'a live run cannot be served by a replay',
  })
  .refine((r) => r.pass === r.metrics.every((m) => m.pass), {
    message: 'the verdict is the conjunction of the metrics',
  });
export type EvalReport = z.infer<typeof EvalReport>;

export function metric(name: string, value: number, op: EvalMetric['op'], threshold: number): EvalMetric {
  return { name, value, op, threshold, pass: op === '>=' ? value >= threshold : value <= threshold };
}
