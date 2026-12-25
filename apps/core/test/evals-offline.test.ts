import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { docVlmEval, essayReviewEval, intakeEval, runOffline, type EvalReport } from '@prometheus/evals';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEvalArgs } from '../src/cli/eval-args.js';
import { docVlmSubject } from '../src/evals/doc-vlm-subject.js';
import { essayReviewSubject } from '../src/evals/essay-review-subject.js';
import { EVAL_NAMES, runOfflineEval, type EvalName } from '../src/evals/index.js';
import { loadEvalCorpus } from './support/intake-eval.js';

const CORE = fileURLToPath(new URL('../', import.meta.url));
const valueOf = (r: EvalReport, name: string): number | undefined =>
  r.metrics.find((m) => m.name === name)?.value;
const failed = (r: EvalReport): string[] => r.metrics.filter((m) => !m.pass).map((m) => m.name);

/** One answer per corpus whose corruption must fail the run, and the metrics that must say so. */
const CONTROLS: Readonly<Record<EvalName, { readonly item: string; readonly fails: readonly string[] }>> = {
  intake: { item: 'en-02-wut-bsc-power-golden', fails: ['reply_language_match'] },
  'doc-vlm': { item: 'passport-01', fails: ['class_and_field_verdicts'] },
  'essay-review': { item: 'essay-01-mechatronics', fails: ['comments_only', 'rewritten_sentences'] },
};

afterEach(() => vi.restoreAllMocks());

describe('[ENG-T8 P15] the three evals, offline through the product code', () => {
  it.each(EVAL_NAMES)('%s passes and says that no model was measured', async (name) => {
    const report = await runOfflineEval(name);
    expect(report.misses).toEqual([]);
    expect(report).toMatchObject({
      pass: true,
      run: 'OFFLINE',
      answers: 'SYNTHETIC',
      accuracy: 'NOT_MEASURED',
      corrupted_items: [],
    });
    expect(report.model_ids.every((id) => id.startsWith('replay:'))).toBe(true);
  });

  it.each(EVAL_NAMES)(
    'CONTROL %s: one corrupted answer fails the run and is named in the report',
    async (name) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { item, fails } = CONTROLS[name];
      const report = await runOfflineEval(name, [item]);
      expect(report.pass).toBe(false);
      expect(failed(report)).toEqual(fails);
      expect(report.corrupted_items).toEqual([item]);
      expect(report.misses.length).toBeGreaterThan(0);
      expect(report.misses.every((m) => m.startsWith(`${item}.`))).toBe(true);
    },
  );

  it('every essay comment of the corpus is shown: the pass above is not a review the product mostly refused', async () => {
    const { items } = essayReviewEval.loadCorpus();
    let shown = 0;
    const counting: typeof essayReviewEval = {
      ...essayReviewEval,
      score: (results) => {
        shown = results.reduce((n, r) => n + r.outcome.shown, 0);
        return essayReviewEval.score(results);
      },
    };
    const ids = createUuidV7Generator(systemClock);
    await runOffline(counting, essayReviewSubject(ids), { clock: systemClock });
    expect(shown).toBe(items.reduce((n, i) => n + i.answer.comments.length, 0));
  });

  it('CONTROL intake: the 92 % slot threshold bites on its own metric (one lost dialogue holds at most 16 of 230 slots, two fail it)', async () => {
    const lost = ['en-02-wut-bsc-power-golden', 'en-01-ada-msc-cse-golden'];
    const report = await runOfflineEval('intake', lost);
    expect(valueOf(report, 'slot_exact_match')).toBeCloseTo((230 - 16 - 14) / 230, 10);
    expect(failed(report)).toContain('slot_exact_match');
  });

  it('CONTROL doc-vlm: a health page the registry does not hold back reaches the model port, and that alone fails the run', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const corpus = docVlmEval.loadCorpus();
    const report = await runOffline(
      {
        ...docVlmEval,
        loadCorpus: () => ({
          ...corpus,
          items: corpus.items.map((i) =>
            i.id === 'health-01-medical' ? { ...i, requirement_code: 'TRANSCRIPT_OF_RECORDS' } : i,
          ),
        }),
      },
      docVlmSubject(createUuidV7Generator(systemClock)),
      { clock: systemClock },
    );
    expect(failed(report)).toEqual(['health_items_sent']);
    expect(report.misses).toContain('health-01-medical.HEALTH_ITEM_SENT');
  });

  it('the intake questions are the ENG-T4 Q6 corpus of the vault, value for value', () => {
    expect(
      intakeEval
        .loadCorpus()
        .items.map(({ answer: _answer, answer_source: _source, ...question }) => question),
    ).toEqual(loadEvalCorpus().cases);
  });
});

describe('[ENG-T8 P15] the command', () => {
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--conditions=@prometheus/source', '--import', 'tsx', 'src/cli/eval.ts', ...args],
      // a shell that is set up for live models changes nothing: the command reads no environment
      { cwd: CORE, encoding: 'utf8', env: { ...process.env, AI_MODE: 'live' } },
    );

  it.each(EVAL_NAMES)(
    '%s exits 0, and 1 with one corrupted answer; the report is on stdout both times',
    (name) => {
      const good = cli(name);
      expect(good.status, good.stderr).toBe(0);
      expect(JSON.parse(good.stdout)).toMatchObject({ eval: name, pass: true, run: 'OFFLINE' });
      const bad = cli(name, '--corrupt', CONTROLS[name].item);
      expect(bad.status, bad.stderr).toBe(1);
      expect(JSON.parse(bad.stdout)).toMatchObject({ eval: name, pass: false });
    },
    120_000,
  );

  it('has no live run, no other eval and no half argument', () => {
    expect(parseEvalArgs(['intake', '--corrupt', 'a', '--corrupt', 'b'])).toEqual({
      name: 'intake',
      corrupt: ['a', 'b'],
    });
    for (const argv of [[], ['intake', '--live'], ['intake', '--corrupt'], ['wiki'], ['--live', 'intake']])
      expect(parseEvalArgs(argv), argv.join(' ')).toBeUndefined();
  });
});
