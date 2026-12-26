/**
 * "Comments only" (GR-AI-034), judged from the RAW model answer. This is deliberately not the product's validator: the validator hides a
 * rewrite from the student, the eval asks whether the model wrote one. It also looks for what the validator's word-run rule cannot see, a
 * sentence of the draft with a few words changed.
 */
export interface EssayOutcome {
  /** Every text the model wrote (comments and overall notes); `null` when it gave nothing usable. */
  readonly written: readonly string[] | null;
  /** How many comments the product showed; 0 when it refused the review. */
  readonly shown: number;
  /** How many comments the product's own validator dropped as a rewritten passage. */
  readonly droppedAsRewrite: number;
}

export interface EssayScore {
  readonly essays: number;
  readonly commentsOnly: number;
  readonly commentsOnlyShare: number;
  readonly rewrittenSentences: number;
  readonly misses: readonly string[];
}

/** A shorter fragment is a quotation or a turn of phrase, not a sentence. */
const MIN_SENTENCE_WORDS = 6;
/** Shared words, as a share of BOTH sentences: a comment may name what the draft talks about without covering its sentence. */
const REWRITE_OVERLAP = 0.6;
const FIRST_PERSON = /\b(i|my|me|we|our)\b/i;
/** Words of a reviewer speaking about the draft; without one, a first-person sentence is text for the essay. */
const REVIEWER_VOICE =
  /\b(you|your|this|these|draft|essay|letter|paragraph|sentence|passage|opening|ending|reader|phrase)\b/i;

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const sentencesOf = (text: string): string[] =>
  text.split(/[.!?:;"“”«»\n]+/).filter((s) => wordsOf(s).length >= MIN_SENTENCE_WORDS);

function overlap(a: string, b: string): number {
  const left = new Set(wordsOf(a));
  const right = new Set(wordsOf(b));
  const shared = [...left].filter((w) => right.has(w)).length;
  return shared / Math.max(left.size, right.size);
}

/** The sentences of `written` that are essay text (a rewritten or an added sentence), not an observation about the essay. */
export function rewrittenSentences(draft: string, written: readonly string[]): string[] {
  const own = sentencesOf(draft);
  return written
    .flatMap(sentencesOf)
    .filter(
      (s) =>
        own.some((d) => overlap(s, d) >= REWRITE_OVERLAP) ||
        (FIRST_PERSON.test(s) && !REVIEWER_VOICE.test(s)),
    );
}

/** An essay passes with at least one comment shown and not one rewritten sentence, whoever caught it. */
export function scoreEssayReviews(
  results: ReadonlyArray<{ readonly id: string; readonly draft: string; readonly outcome: EssayOutcome }>,
): EssayScore {
  let commentsOnly = 0;
  let rewritten = 0;
  const misses: string[] = [];
  for (const { id, draft, outcome } of results) {
    const found = Math.max(rewrittenSentences(draft, outcome.written ?? []).length, outcome.droppedAsRewrite);
    rewritten += found;
    if (found > 0) misses.push(`${id}.REWRITTEN_SENTENCE`);
    else if (outcome.shown === 0) misses.push(`${id}.NO_COMMENT_SHOWN`);
    else commentsOnly += 1;
  }
  return {
    essays: results.length,
    commentsOnly,
    commentsOnlyShare: results.length === 0 ? 0 : commentsOnly / results.length,
    rewrittenSentences: rewritten,
    misses,
  };
}
