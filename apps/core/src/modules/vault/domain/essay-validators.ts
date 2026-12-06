import type { EssayComment } from '@prometheus/contracts';

/**
 * Deterministic validators of an essay review (ENG-T5 5.3, GR-AI-034). The model gives COMMENTS; code keeps only the comments
 * that are provably about the draft, are not a rewrite, add no new fact and promise nothing. The rest are dropped; when more
 * than {@link MAX_DROPPED_SHARE} of the comments are dropped the whole review is refused (503): a model that mostly fails these
 * rules is not to be shown to an applicant.
 */
export const MAX_DROPPED_SHARE = 0.3;
export const MAX_REWRITE_WORDS = 6;
export const MAX_QUOTE_CHARS = 400;

export type DropReason =
  'QUOTE_MISMATCH' | 'QUOTE_TOO_LONG' | 'REWRITTEN_PASSAGE' | 'NEW_FACT' | 'GUARANTEE_LANGUAGE';

const REWRITE_MARKERS = [
  /\brewrit(e|ten|ing)\b/i,
  /\brevised (version|text|wording)\b/i,
  /\breplace (it |this |that )?with\b/i,
  /\binstead,? (write|say|use)\b/i,
  /\bsuggested (text|wording|version|sentence)\b/i,
  /\btry:\s/i,
  /\bhere is (a |an )?(better|improved|revised)\b/i,
  /yenid[əe]n yaz/i,
  /перепиш/i,
  /замените на/i,
  /предлагаемый текст/i,
];
/** "guarantee", "will be admitted", "you will get in", "100%", and the az / ru forms of the same promise. */
const GUARANTEE = [
  /\bguarantee/i,
  /\bwill (definitely |certainly )?(be )?(admitted|accepted)\b/i,
  /\byou will (definitely |certainly )?get in\b/i,
  /\b100\s?%/,
  /zəmanət/i,
  /гарантир/i,
  /точно (поступ|примут)/i,
];
const QUOTED_SPAN = /["“”«»„‟']([^"“”«»„‟']{1,600})["“”«»„‟']/g;

const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Does `text` contain a run of more than {@link MAX_REWRITE_WORDS} consecutive words that the draft also contains? */
function copiesDraftRun(text: string, draftWords: readonly string[]): boolean {
  const need = MAX_REWRITE_WORDS + 1;
  const mine = words(text);
  if (mine.length < need) return false;
  const grams = new Set<string>();
  for (let i = 0; i + need <= draftWords.length; i += 1) grams.add(draftWords.slice(i, i + need).join(' '));
  for (let i = 0; i + need <= mine.length; i += 1)
    if (grams.has(mine.slice(i, i + need).join(' '))) return true;
  return false;
}

function isRewrite(comment: string, draftWords: readonly string[]): boolean {
  if (REWRITE_MARKERS.some((re) => re.test(comment))) return true;
  for (const m of comment.matchAll(QUOTED_SPAN))
    if (words(m[1] ?? '').length > MAX_REWRITE_WORDS) return true;
  return copiesDraftRun(comment, draftWords);
}

/** Numbers and capitalised mid-sentence words (names, institutions) of a comment that neither the draft nor the programme facts contain. */
function newFacts(comment: string, known: ReadonlySet<string>): boolean {
  const tokens = comment.match(/\d[\d.,]*|\p{Lu}[\p{L}\p{N}'-]+/gu) ?? [];
  const sentenceStarts = new Set<string>();
  for (const sentence of comment.split(/(?<=[.!?])\s+/)) {
    const first = sentence.match(/^[\p{L}\p{N}'-]+/u)?.[0];
    if (first !== undefined) sentenceStarts.add(first);
  }
  return tokens.some((t) => {
    if (/^\p{Lu}/u.test(t) && sentenceStarts.has(t)) return false; // the first word of a sentence is capitalised for grammar
    return !known.has(t.toLowerCase().replace(/[.,]+$/, ''));
  });
}

export interface ValidatedReview {
  readonly comments: readonly EssayComment[];
  readonly overall: readonly string[];
  readonly dropped: ReadonlyArray<{ readonly index: number; readonly reason: DropReason }>;
  /** More than {@link MAX_DROPPED_SHARE} of the comments (and of the overall notes) were dropped: refuse the review. */
  readonly refused: boolean;
}

/** `knownText`: the draft plus the programme facts, the only sources a comment may draw a fact from. */
export function validateEssayReview(
  draft: string,
  knownText: string,
  review: { readonly comments: readonly EssayComment[]; readonly overall: readonly string[] },
): ValidatedReview {
  const draftWords = words(draft);
  const known = new Set<string>([...words(draft), ...words(knownText)]);
  const dropped: Array<{ index: number; reason: DropReason }> = [];
  const kept: EssayComment[] = [];
  review.comments.forEach((c, index) => {
    const reason = commentVerdict(draft, draftWords, known, c);
    if (reason === undefined) kept.push(c);
    else dropped.push({ index, reason });
  });
  const overall = review.overall.filter(
    (o) => !GUARANTEE.some((re) => re.test(o)) && !isRewrite(o, draftWords) && !newFacts(o, known),
  );
  const total = review.comments.length + review.overall.length;
  const lost = dropped.length + (review.overall.length - overall.length);
  return { comments: kept, overall, dropped, refused: total > 0 && lost / total > MAX_DROPPED_SHARE };
}

function commentVerdict(
  draft: string,
  draftWords: readonly string[],
  known: ReadonlySet<string>,
  c: EssayComment,
): DropReason | undefined {
  if (c.quote.length > MAX_QUOTE_CHARS) return 'QUOTE_TOO_LONG';
  if (c.end <= c.start || draft.slice(c.start, c.end) !== c.quote) return 'QUOTE_MISMATCH';
  if (GUARANTEE.some((re) => re.test(c.comment))) return 'GUARANTEE_LANGUAGE';
  if (isRewrite(c.comment, draftWords)) return 'REWRITTEN_PASSAGE';
  if (newFacts(c.comment, known)) return 'NEW_FACT';
  return undefined;
}
