import {
  CassetteStore,
  MemoryEconomics,
  ModelRouter,
  ROUTES,
  ReplayAdapter,
  cassetteKey,
  cassetteMaterialFor,
  loadPrompt,
  type Cassette,
  type EconomicsPort,
  type GenerateCall,
  type ModelAdapterPort,
} from '@prometheus/ai';
import type { ModelFamily, RouteId } from '@prometheus/contracts';
import type { ClockPort } from '@prometheus/kernel';
import type { Corpus, CorpusItem } from './corpus.js';
import { ModelCallObserver } from './observed-adapters.js';
import { EVAL_REPORT_SCHEMA, EvalReport, type EvalMetric } from './report.js';

/** One scored item: what the product made of it, and how many requests reached a model while it did. */
export interface ItemResult<I, O> {
  readonly item: I;
  readonly outcome: O;
  readonly modelCalls: number;
}

export interface Score {
  readonly metrics: readonly EvalMetric[];
  /** Item ids and codes only. */
  readonly misses: readonly string[];
}

/** What is asked and how it is judged. Pure: a definition knows nothing of the product code that answers. */
export interface EvalDefinition<I extends CorpusItem, O> {
  readonly name: string;
  readonly route: RouteId;
  readonly loadCorpus: () => Corpus<I>;
  /** The committed model answer, as the model would send it; `null` for an item no model may see. */
  readonly answerText: (item: I) => string | null;
  /** The same answer spoiled in the way this eval must catch (the failing control). */
  readonly corruptAnswer: (item: I) => string;
  readonly score: (results: ReadonlyArray<ItemResult<I, O>>) => Score;
}

export type CallInput = Pick<GenerateCall<unknown>, 'vars' | 'untrusted' | 'images'>;

/** The product code under test, bound by the application that owns it. */
export interface EvalSubject<I, O> {
  run(item: I, router: ModelRouter): Promise<O>;
  /** What the product asks the model for this item. A drift from the real call is a cassette miss, never a pass. */
  callInput(item: I): CallInput;
}

export interface LiveModels {
  readonly adapters: Readonly<Record<ModelFamily, ModelAdapterPort>>;
  readonly economics: EconomicsPort;
}

export class EvalSetupError extends Error {
  override readonly name = 'EvalSetupError';
}

function cassettesOf<I extends CorpusItem, O>(
  def: EvalDefinition<I, O>,
  subject: EvalSubject<I, O>,
  items: readonly I[],
  corrupt: readonly string[],
): CassetteStore {
  const cassettes: Cassette[] = [];
  for (const item of items) {
    const answer = def.answerText(item);
    if (answer === null) {
      if (corrupt.includes(item.id)) throw new EvalSetupError(`${item.id} has no answer to corrupt`);
      continue;
    }
    const material = cassetteMaterialFor(
      { route: def.route, ...subject.callInput(item) },
      ROUTES[def.route].primary,
    );
    cassettes.push({
      key: cassetteKey(material),
      material,
      note: `${def.name} ${item.id}`,
      response: {
        kind: 'GENERATE',
        text: corrupt.includes(item.id) ? def.corruptAnswer(item) : answer,
        inputTokens: 900,
        outputTokens: 300,
      },
    });
  }
  const store = new CassetteStore(cassettes);
  if (store.size !== cassettes.length)
    throw new EvalSetupError(`${def.name}: two items ask the same question`);
  return store;
}

async function measure<I extends CorpusItem, O>(args: {
  readonly def: EvalDefinition<I, O>;
  readonly subject: EvalSubject<I, O>;
  readonly corpus: Corpus<I>;
  readonly models: LiveModels;
  readonly clock: ClockPort;
  readonly labels: Pick<EvalReport, 'run' | 'answers' | 'accuracy' | 'corrupted_items'>;
}): Promise<EvalReport> {
  const { def, corpus } = args;
  const promptId = ROUTES[def.route].promptId;
  if (promptId === undefined) throw new EvalSetupError(`${def.route} has no prompt`);
  const prompt = loadPrompt(promptId);
  const observer = new ModelCallObserver(args.models.adapters);
  const router = new ModelRouter({ adapters: observer.adapters, economics: args.models.economics });
  const results: Array<ItemResult<I, O>> = [];
  for (const item of corpus.items) {
    const before = observer.calls;
    const outcome = await args.subject.run(item, router);
    results.push({ item, outcome, modelCalls: observer.calls - before });
  }
  const { metrics, misses } = def.score(results);
  return EvalReport.parse({
    schema: EVAL_REPORT_SCHEMA,
    eval: def.name,
    ...args.labels,
    generated_at: args.clock.now().toISOString(),
    corpus: { name: corpus.name, sha256: corpus.sha256, items: corpus.items.length },
    prompt: { id: prompt.id, version: prompt.version, sha256: prompt.sha256 },
    model_ids: observer.modelIds,
    metrics,
    misses,
    pass: metrics.every((m) => m.pass),
  });
}

/**
 * The committed answers through the real pipeline: ModelRouter (route policy, schema, repair) over a replay adapter, then the product's
 * own validators. No vendor, no key, no network; it measures the pipeline and the thresholds, never a model.
 */
export function runOffline<I extends CorpusItem, O>(
  def: EvalDefinition<I, O>,
  subject: EvalSubject<I, O>,
  options: { readonly clock: ClockPort; readonly corrupt?: readonly string[] },
): Promise<EvalReport> {
  const corpus = def.loadCorpus();
  const corrupt = options.corrupt ?? [];
  const unknown = corrupt.find((id) => !corpus.items.some((i) => i.id === id));
  if (unknown !== undefined) throw new EvalSetupError(`${def.name} has no item ${unknown}`);
  const replay = new ReplayAdapter(cassettesOf(def, subject, corpus.items, corrupt));
  return measure({
    def,
    subject,
    corpus,
    models: { adapters: { 'openai-gpt': replay, 'google-gemini': replay }, economics: new MemoryEconomics() },
    clock: options.clock,
    labels: {
      run: 'OFFLINE',
      // one written answer makes the whole set synthetic
      answers: corpus.items.every((i) => i.answer_source === 'RECORDED') ? 'RECORDED' : 'SYNTHETIC',
      accuracy: 'NOT_MEASURED',
      corrupted_items: [...corrupt],
    },
  });
}

/** The same corpus, subject and scorer against real endpoints: the committed answers are never read. */
export function runLive<I extends CorpusItem, O>(
  def: EvalDefinition<I, O>,
  subject: EvalSubject<I, O>,
  options: { readonly clock: ClockPort; readonly models: LiveModels },
): Promise<EvalReport> {
  return measure({
    def,
    subject,
    corpus: def.loadCorpus(),
    models: options.models,
    clock: options.clock,
    labels: { run: 'LIVE', answers: 'RECORDED', accuracy: 'MEASURED', corrupted_items: [] },
  });
}
