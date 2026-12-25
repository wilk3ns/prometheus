import {
  docVlmEval,
  essayReviewEval,
  intakeEval,
  runLive,
  runOffline,
  type CorpusItem,
  type EvalDefinition,
  type EvalReport,
  type EvalSubject,
  type LiveModels,
} from '@prometheus/evals';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { docVlmSubject } from './doc-vlm-subject.js';
import { essayReviewSubject } from './essay-review-subject.js';
import { intakeSubject } from './intake-subject.js';

/** The three evals of ENG-T8 ADR-15, each bound to the product code it judges. */
export const EVAL_NAMES = ['intake', 'doc-vlm', 'essay-review'] as const;
export type EvalName = (typeof EVAL_NAMES)[number];

interface BoundEval {
  offline(corrupt: readonly string[]): Promise<EvalReport>;
  live(models: LiveModels): Promise<EvalReport>;
}

const clock = systemClock;
const ids = createUuidV7Generator(clock);

const bind = <I extends CorpusItem, O>(def: EvalDefinition<I, O>, subject: EvalSubject<I, O>): BoundEval => ({
  offline: (corrupt) => runOffline(def, subject, { clock, corrupt }),
  live: (models) => runLive(def, subject, { clock, models }),
});

const EVALS: Readonly<Record<EvalName, BoundEval>> = {
  intake: bind(intakeEval, intakeSubject(ids)),
  'doc-vlm': bind(docVlmEval, docVlmSubject(ids)),
  'essay-review': bind(essayReviewEval, essayReviewSubject(ids)),
};

/** `corrupt`: ids of items whose committed answer is spoiled first (the failing controls). */
export const runOfflineEval = (name: EvalName, corrupt: readonly string[] = []): Promise<EvalReport> =>
  EVALS[name].offline(corrupt);

export const runEvalWithModels = (name: EvalName, models: LiveModels): Promise<EvalReport> =>
  EVALS[name].live(models);
