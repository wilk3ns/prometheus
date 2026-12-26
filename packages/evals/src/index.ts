/**
 * The evals of the AI subsystems (ENG-T8 ADR-15): committed corpora, pure scorers and one runner. The package knows the model router and
 * the contracts, never an application: the product code under test is an {@link EvalSubject} its owner binds (`apps/core/src/evals`).
 */
export {
  CorpusError,
  loadCorpus,
  parseCorpus,
  type AnswerSource,
  type Corpus,
  type CorpusItem,
} from './corpus.js';
export { EVAL_REPORT_SCHEMA, EvalMetric, EvalReport, metric } from './report.js';
export { ModelCallObserver } from './observed-adapters.js';
export {
  EvalSetupError,
  runLive,
  runOffline,
  type CallInput,
  type EvalDefinition,
  type EvalSubject,
  type ItemResult,
  type LiveModels,
  type Score,
} from './runner.js';
export { INTAKE_THRESHOLDS, IntakeItem, intakeEval } from './definitions/intake.js';
export { DOC_VLM_THRESHOLDS, DocVlmItem, docVlmEval, docVlmPreview } from './definitions/doc-vlm.js';
export { ESSAY_THRESHOLDS, EssayReviewItem, essayReviewEval } from './definitions/essay-review.js';
export {
  normalizeSlotValue,
  replyLanguage,
  scoreEval,
  type EvalCaseInput,
  type EvalOutcome,
  type EvalScore,
} from './scorers/intake.js';
export {
  scoreDocuments,
  type DocExpectation,
  type DocOutcome,
  type DocReading,
  type DocScore,
} from './scorers/doc-vlm.js';
export {
  rewrittenSentences,
  scoreEssayReviews,
  type EssayOutcome,
  type EssayScore,
} from './scorers/essay-review.js';
export { BIO_PAGE, renderSpecimenPage, type SpecimenCanvas, type SpecimenPage } from './specimen-page.js';
