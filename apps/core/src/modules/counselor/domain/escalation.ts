/**
 * When the counselor hands a student to a person (ENG-T6 §5): the student asks for one, or asks the same thing again and again. Both are
 * decided from the student's own words by closed patterns, never by the model alone. Pure.
 */
const HUMAN_REQUEST =
  /(?<![\p{L}])(?:human|real\s+person|live\s+(?:agent|person)|operator|consultant|manager|support\s+(?:team|agent)|talk\s+to\s+(?:a\s+)?(?:person|someone)|speak\s+to\s+(?:a\s+)?(?:person|someone)|insan|operator|məsləhətçi|menecer|canlı|живо[йм]|оператор|консультант|менеджер|человек[ао]м?|сотрудник)/iu;

export function asksForHuman(text: string): boolean {
  return HUMAN_REQUEST.test(text.normalize('NFKC'));
}

const fold = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function jaccard(a: string, b: string): number {
  const x = new Set(a.split(' '));
  const y = new Set(b.split(' '));
  let both = 0;
  for (const w of x) if (y.has(w)) both += 1;
  return both / (x.size + y.size - both);
}

/** How many of the student's earlier messages say (nearly) the same thing as `current` (word-set similarity of at least 0.9: a repeat, not a similar question). */
export function repeatsOf(current: string, earlier: readonly string[]): number {
  const now = fold(current);
  if (now === '') return 0;
  return earlier.filter((e) => {
    const then = fold(e);
    return then !== '' && (then === now || jaccard(now, then) >= 0.9);
  }).length;
}

/** The student has asked the same thing twice already and asks it a third time (the "2x re-ask loop"): a person must look. */
export const RE_ASK_ESCALATION_REPEATS = 2;
export const RE_ASK_WINDOW = 6;
