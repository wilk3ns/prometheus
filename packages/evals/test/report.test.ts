import { describe, expect, it } from 'vitest';
import { EVAL_REPORT_SCHEMA, EvalReport, metric } from '../src/index.js';

const offline = {
  schema: EVAL_REPORT_SCHEMA,
  eval: 'intake',
  run: 'OFFLINE',
  answers: 'SYNTHETIC',
  accuracy: 'NOT_MEASURED',
  generated_at: '2026-12-25T00:00:00.000Z',
  corpus: { name: 'intake', sha256: 'a'.repeat(64), items: 1 },
  prompt: { id: 'intake.chat', version: '1.0.0', sha256: 'b'.repeat(64) },
  model_ids: ['replay:some-model'],
  corrupted_items: [],
  metrics: [metric('slot_exact_match', 1, '>=', 0.92)],
  misses: [],
  pass: true,
};
const live = {
  ...offline,
  run: 'LIVE',
  answers: 'RECORDED',
  accuracy: 'MEASURED',
  model_ids: ['some-model'],
};
const accepts = (report: unknown): boolean => EvalReport.safeParse(report).success;

describe('[ENG-T8 P15] the report can never claim more than the run measured', () => {
  it('an offline and a live report are valid as they are', () => {
    expect(accepts(offline)).toBe(true);
    expect(accepts(live)).toBe(true);
  });

  it('an offline run cannot say MEASURED, also not over recorded answers', () => {
    expect(accepts({ ...offline, accuracy: 'MEASURED' })).toBe(false);
    expect(accepts({ ...offline, answers: 'RECORDED', accuracy: 'MEASURED' })).toBe(false);
    expect(accepts({ ...offline, answers: 'RECORDED' })).toBe(true);
  });

  it('a live run cannot carry written answers or a replayed model', () => {
    expect(accepts({ ...live, answers: 'SYNTHETIC' })).toBe(false);
    expect(accepts({ ...live, model_ids: ['replay:some-model'] })).toBe(false);
  });

  it('the verdict follows the metrics', () => {
    expect(accepts({ ...offline, metrics: [metric('slot_exact_match', 0.91, '>=', 0.92)] })).toBe(false);
    expect(metric('x', 0.92, '>=', 0.92).pass).toBe(true);
    expect(metric('x', 1, '<=', 0).pass).toBe(false);
  });
});
