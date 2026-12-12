/**
 * The deterministic Slice Card selector (TC-19 F-12.2): NO model chooses what the counselor reads. The applicant's own programmes come first,
 * then the keyword class of the question (`docs`, `tuition_aid`, `city`, `dorms`). At most 5 cards per turn. Pure.
 */
export type CardKind = 'docs' | 'tuition_aid' | 'city' | 'dorms';

export const MAX_CARDS_PER_TURN = 5;

/** The Wiki nodes of one programme the applicant is on (an application, or a shortlisted match before payment). */
export interface ProgramContext {
  readonly specId: string;
  readonly universityId: string;
  readonly cityId: string;
}

/** `key`: the primary key of the card's node: the spec id (docs), the university id (tuition_aid, dorms) or the city id (city). */
export interface CardRef {
  readonly kind: CardKind;
  readonly key: string;
}

const KEYWORDS: ReadonlyArray<readonly [CardKind, RegExp]> = [
  [
    'docs',
    /document|diploma|passport|apostille|translat|checklist|transcript|certificate|requirement|sənəd|diplom|pasport|apostil|tərcümə|tələb|документ|диплом|паспорт|апостил|перевод|требовани|справк/iu,
  ],
  [
    'tuition_aid',
    /tuition|fee|scholarship|price|cost|pay|stipend|aid|waiver|təhsil haqq|təqaüd|qiymət|ödəniş|haqq|стои[мт]|оплат|стипенди|цен|плат|скидк|грант/iu,
  ],
  [
    'city',
    /city|living|rent|transport|visa|weather|safe|şəhər|yaşayış|kirayə|nəqliyyat|viza|город|жиль[её]|проживани|аренд|транспорт|виза/iu,
  ],
  [
    'dorms',
    /dorm|housing|accommodation|residence|hostel|yataqxana|yaşayış yeri|общежити|жиль[её]|проживани|комнат/iu,
  ],
];

/** The kinds a question is about, in the fixed order docs, tuition_aid, city, dorms (a question about nothing in particular is `docs`). */
export function questionKinds(text: string): CardKind[] {
  const kinds = KEYWORDS.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);
  return kinds.length === 0 ? ['docs'] : kinds;
}

const refFor = (kind: CardKind, p: ProgramContext): CardRef => ({
  kind,
  key: kind === 'docs' ? p.specId : kind === 'city' ? p.cityId : p.universityId,
});

/** Own programmes first, then the question's kinds; distinct refs, at most {@link MAX_CARDS_PER_TURN}, the order IS the truncation rank (last dropped first). */
export function selectCardRefs(programs: readonly ProgramContext[], questionText: string): CardRef[] {
  const wanted = questionKinds(questionText);
  const all: CardKind[] = ['docs', 'tuition_aid', 'city', 'dorms'];
  // the asked kinds first, then the rest of the four in their fixed order: a question about fees still carries the programme's document card
  const order = [...wanted, ...all.filter((k) => !wanted.includes(k))];
  const refs: CardRef[] = [];
  const seen = new Set<string>();
  for (const kind of order) {
    for (const program of programs) {
      const ref = refFor(kind, program);
      const id = `${ref.kind}:${ref.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      refs.push(ref);
    }
  }
  return refs.slice(0, MAX_CARDS_PER_TURN);
}
