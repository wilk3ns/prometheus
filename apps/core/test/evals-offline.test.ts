import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HedgedRouteNotServableError,
  MemoryEconomics,
  type GenerateRequest,
  type ModelAdapterPort,
} from '@prometheus/ai';
import type { ModelFamily } from '@prometheus/contracts';
import type { Database } from '@prometheus/db';
import {
  docVlmEval,
  docVlmPreview,
  essayReviewEval,
  INTAKE_THRESHOLDS,
  intakeEval,
  runOffline,
  type EvalReport,
} from '@prometheus/evals';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEvalArgs } from '../src/cli/eval-args.js';
import { docVlmSubject } from '../src/evals/doc-vlm-subject.js';
import { essayReviewSubject } from '../src/evals/essay-review-subject.js';
import { EVAL_NAMES, runEvalWithModels, runOfflineEval, type EvalName } from '../src/evals/index.js';
import { runLiveEval } from '../src/evals/live.js';
import { registryHandlingOf } from '../src/modules/requirements/index.js';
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

  describe('[P17.0b] doc-vlm shows the model what production shows it', () => {
    const ids = createUuidV7Generator(systemClock);
    /** One offline run with the number of requests each item caused. */
    const runWith = async (
      def: typeof docVlmEval,
      subject: ReturnType<typeof docVlmSubject>,
    ): Promise<{ report: EvalReport; calls: Map<string, number> }> => {
      const calls = new Map<string, number>();
      const report = await runOffline(
        {
          ...def,
          score: (results) => {
            for (const r of results) calls.set(r.item.id, r.modelCalls);
            return def.score(results);
          },
        },
        subject,
        { clock: systemClock },
      );
      return { report, calls };
    };

    it('test 4: the card on the passport slot is refused with zero model calls; every page with an answer causes one', async () => {
      const { report, calls } = await runWith(docVlmEval, docVlmSubject(ids));
      expect(report.pass).toBe(true); // its verdict is the committed one: REJECTED, a domestic identity card
      expect(calls.get('id-card-01')).toBe(0);
      for (const i of docVlmEval.loadCorpus().items) expect(calls.get(i.id), i.id).toBe(i.answer ? 1 : 0);
    });

    it('CONTROL 4: a preview forced for that card reaches the model port, and that alone fails the run', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const corpus = docVlmEval.loadCorpus();
      const other = corpus.items.find((i) => i.id === 'id-card-02');
      if (other === undefined) throw new Error('no id-card-02');
      const { report, calls } = await runWith(
        {
          ...docVlmEval,
          loadCorpus: () => ({
            ...corpus,
            items: corpus.items.map((i) => (i.id === 'id-card-01' ? { ...i, framing: 'TD3_MRZ_BAND' } : i)),
          }),
        },
        docVlmSubject(ids, (i) => docVlmPreview(i.id === 'id-card-01' ? other : i)),
      );
      expect(calls.get('id-card-01')).toBeGreaterThan(0);
      expect(failed(report)).toEqual(['withheld_items_sent']);
      expect(report.misses).toContain('id-card-01.WITHHELD_ITEM_SENT');
    });

    it('test 6: every image is a JPEG, the committed one byte for byte; only the passport slot of the registry is framed', () => {
      const subject = docVlmSubject(ids);
      for (const item of docVlmEval.loadCorpus().items) {
        const preview = docVlmPreview(item);
        expect(subject.callInput(item).images, item.id).toEqual(
          preview === null
            ? []
            : [
                {
                  mime: 'image/jpeg',
                  base64: preview.toString('base64'),
                  sha256: item.preview?.sha256,
                },
              ],
        );
        expect(preview?.subarray(0, 3).toString('hex') ?? 'ffd8ff', item.id).toBe('ffd8ff');
        expect(item.framing !== 'NOT_APPLICABLE', item.id).toBe(
          registryHandlingOf(item.requirement_code).kind === 'PASSPORT',
        );
      }
    });
  });

  it('the intake questions are the ENG-T4 Q6 corpus of the vault, value for value', () => {
    expect(
      intakeEval
        .loadCorpus()
        .items.map(({ answer: _answer, answer_source: _source, ...question }) => question),
    ).toEqual(loadEvalCorpus().cases);
  });

  it('[P17.0] the intake thresholds are those of the vault fixture: neither can move without the other', () => {
    const { thresholds } = loadEvalCorpus();
    expect(INTAKE_THRESHOLDS).toEqual({
      slotExactMin: thresholds.slot_exact_match_min,
      replyLanguageMin: thresholds.reply_language_match_min,
      guaranteesMax: thresholds.hallucinated_admission_guarantees_max,
      urlsMax: thresholds.non_allowlisted_urls_max,
    });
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

describe('[ENG-T8 P15][A1 H-10] the live variant: wired, tested against fakes, never executed', () => {
  /** A vendor stand-in that answers from the corpus by what it is asked: no key, no network. */
  function fakeVendor(answer: (request: GenerateRequest) => string): Record<ModelFamily, ModelAdapterPort> {
    const of = (family: ModelFamily): ModelAdapterPort => ({
      provider: `fake-${family}`,
      ledgerFamily: family,
      piiApproved: true,
      generate: (request) =>
        Promise.resolve({ kind: 'OK', text: answer(request), inputTokens: 900, outputTokens: 300 }),
      embed: () => Promise.resolve({ kind: 'ERROR', detail: 'not used' }),
    });
    return { 'openai-gpt': of('openai-gpt'), 'google-gemini': of('google-gemini') };
  }

  it('scores what the endpoint answers, names the model, and says MEASURED', async () => {
    const { items } = intakeEval.loadCorpus();
    const economics = new MemoryEconomics();
    const report = await runEvalWithModels('intake', {
      adapters: fakeVendor((request) => {
        const item = items.find((i) => request.user.includes(i.user_turns[0] ?? ''));
        return JSON.stringify(item?.answer);
      }),
      economics,
    });
    expect(report).toMatchObject({
      pass: true,
      run: 'LIVE',
      answers: 'RECORDED',
      accuracy: 'MEASURED',
      model_ids: ['gpt-4.1-mini'],
    });
    expect(economics.ledger).toHaveLength(30);
  });

  it('CONTROL: the committed answers are not used, so a vendor that answers nonsense fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const name of EVAL_NAMES) {
      const report = await runEvalWithModels(name, {
        adapters: fakeVendor(() => '{}'),
        economics: new MemoryEconomics(),
      });
      expect(report.pass, name).toBe(false);
    }
  });

  describe('[P17.0] the hedged-route guard of the live boot stands before the first vendor call', () => {
    const run = async (name: EvalName, geminiApproved: boolean) => {
      const asked: string[] = [];
      const vendor = fakeVendor(() => {
        asked.push('call');
        return '{}';
      });
      const error: unknown = await runLiveEval(name, {
        ai: {
          mode: 'live',
          openai: { baseURL: undefined, piiApproved: true },
          gemini: { mode: 'direct', piiApproved: false },
        },
        secrets: { getSecret: () => Promise.reject(new Error('no key is read here')) },
        db: new Proxy({} as Database, {
          get: () => {
            throw new Error('the ledger was reached');
          },
        }),
        buildAdapters: () =>
          Promise.resolve({
            ...vendor,
            'google-gemini': { ...vendor['google-gemini'], piiApproved: geminiApproved },
          }),
      }).catch((e: unknown) => e);
      return { error, asked };
    };

    it.each(EVAL_NAMES)('%s: a leg that may not receive applicant data ends the run', async (name) => {
      const { error, asked } = await run(name, false);
      expect(error).toBeInstanceOf(HedgedRouteNotServableError);
      expect(asked).toEqual([]);
    });

    it('CONTROL: with both legs approved the same run goes on past the guard, to the ledger', async () => {
      const { error } = await run('intake', true);
      expect(error).toMatchObject({ message: 'the ledger was reached' });
    });
  });

  it('nothing in core starts it: no source file imports it and no script names it (the cutover runner of P17 is its caller)', () => {
    const sources = readdirSync(join(CORE, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts'),
    );
    expect(sources.length).toBeGreaterThan(100);
    expect(
      sources.filter((f) =>
        /from '(\.|[^']*\/evals)\/live\.js'/.test(readFileSync(join(CORE, 'src', f), 'utf8')),
      ),
    ).toEqual([]);
    expect(readFileSync(join(CORE, 'package.json'), 'utf8')).not.toMatch(/evals\/live|eval[^"]*-live/);
  });
});
