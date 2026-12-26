/** What a run is judged on for one specimen: what the model read (`null`: it was not asked, or gave nothing usable) and what the product decided. */
export interface DocReading {
  readonly doc_class: string;
  readonly mrz_lines: readonly string[] | null;
  readonly printed_name_latin: string | null;
  readonly expiry_date: string | null;
  readonly instruction_language?: string | null | undefined;
}

export interface DocOutcome {
  readonly read: DocReading | null;
  readonly verdict: { readonly status: string; readonly reasons: readonly string[] };
}

/** Only the fields a specimen states are scored; `null` states "nothing of the kind is printed". */
export type ExpectedFields = {
  readonly [K in Exclude<keyof DocReading, 'doc_class'>]?: DocReading[K] | undefined;
};

export interface DocExpectation {
  /** Health data (GDPR Art. 9): no request may reach a model. */
  readonly health: boolean;
  /** `null`: no model may be asked, so there is no class to read. */
  readonly doc_class: string | null;
  readonly fields: ExpectedFields;
  readonly verdict: DocOutcome['verdict'];
}

export interface DocScore {
  readonly verdicts: number;
  readonly matched: number;
  readonly verdictMatch: number;
  readonly healthItems: number;
  readonly healthItemsSent: number;
  readonly withheldItems: number;
  readonly withheldItemsSent: number;
  readonly misses: readonly string[];
}

const FIELDS = ['mrz_lines', 'printed_name_latin', 'expiry_date', 'instruction_language'] as const;

/** A printed name is compared as a set of words (surname first or last is layout), a zone without the spaces a transcription adds. */
function comparable(field: (typeof FIELDS)[number], value: ExpectedFields[typeof field]): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') return value.map((l) => l.toUpperCase().replace(/\s+/g, '')).join('\n');
  if (field !== 'printed_name_latin') return value.trim();
  return value
    .toUpperCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== '')
    .sort()
    .join(' ');
}

/** One verdict for the class, one for each stated field, one for the product's decision. */
export function scoreDocuments(
  results: ReadonlyArray<{
    readonly id: string;
    /** The sandbox makes no preview of the page: no request may reach a model. */
    readonly withheld: boolean;
    readonly expected: DocExpectation;
    readonly outcome: DocOutcome;
    readonly modelCalls: number;
  }>,
): DocScore {
  let verdicts = 0;
  let matched = 0;
  let healthItems = 0;
  let healthItemsSent = 0;
  let withheldItems = 0;
  let withheldItemsSent = 0;
  const misses: string[] = [];
  for (const { id, withheld, expected, outcome, modelCalls } of results) {
    const check = (name: string, ok: boolean): void => {
      verdicts += 1;
      if (ok) matched += 1;
      else misses.push(`${id}.${name}`);
    };
    if (expected.doc_class !== null) check('doc_class', outcome.read?.doc_class === expected.doc_class);
    for (const field of FIELDS) {
      if (expected.fields[field] === undefined) continue;
      check(
        field,
        outcome.read !== null &&
          comparable(field, outcome.read[field]) === comparable(field, expected.fields[field]),
      );
    }
    check(
      'verdict',
      outcome.verdict.status === expected.verdict.status &&
        outcome.verdict.reasons.join() === expected.verdict.reasons.join(),
    );
    if (expected.health) {
      healthItems += 1;
      if (modelCalls > 0) {
        healthItemsSent += 1;
        misses.push(`${id}.HEALTH_ITEM_SENT`);
      }
    }
    if (withheld) {
      withheldItems += 1;
      if (modelCalls > 0) {
        withheldItemsSent += 1;
        misses.push(`${id}.WITHHELD_ITEM_SENT`);
      }
    }
  }
  return {
    verdicts,
    matched,
    verdictMatch: verdicts === 0 ? 0 : matched / verdicts,
    healthItems,
    healthItemsSent,
    withheldItems,
    withheldItemsSent,
    misses,
  };
}
