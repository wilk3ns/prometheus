import { z } from 'zod';

/**
 * Upload constraints of one document requirement (ENG-T5 4.1 step 4). A `slot_group` holds the STRICTEST COMMON
 * DENOMINATOR across the applicant's active applications, so one upload satisfies every university that asks for it.
 * Absent keys mean "no limit from this source".
 */
export const DocumentConstraints = z.object({
  max_mb: z.number().positive().optional(),
  max_pages: z.int().positive().optional(),
  formats: z.array(z.enum(['PDF', 'JPEG', 'PNG'])).optional(),
  min_validity_months: z.int().min(0).optional(),
  max_exam_age_months: z.int().positive().optional(),
  ascii_filenames_only: z.boolean().optional(),
  preserve_pades: z.boolean().optional(),
});
export type DocumentConstraints = z.infer<typeof DocumentConstraints>;

const min = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);
const max = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);

/**
 * `min(max_mb)`, `min(max_pages)`, format intersection, `max(min_validity_months)`, `min(max_exam_age_months)`,
 * `OR(ascii_filenames_only)`, `OR(preserve_pades)`. Commutative, associative and idempotent (property-tested), so the
 * result never depends on the order in which sibling WF-02 runs apply. An empty format intersection stays `[]`
 * (unsatisfiable by any file) and is reported by `isSatisfiable`, never silently widened.
 */
export function strictest(a: DocumentConstraints, b: DocumentConstraints): DocumentConstraints {
  const out: { -readonly [K in keyof DocumentConstraints]: DocumentConstraints[K] } = {};
  const maxMb = min(a.max_mb, b.max_mb);
  if (maxMb !== undefined) out.max_mb = maxMb;
  const maxPages = min(a.max_pages, b.max_pages);
  if (maxPages !== undefined) out.max_pages = maxPages;
  if (a.formats !== undefined || b.formats !== undefined) {
    const left = a.formats ?? b.formats ?? [];
    const right = b.formats ?? a.formats ?? [];
    out.formats = (['PDF', 'JPEG', 'PNG'] as const).filter((f) => left.includes(f) && right.includes(f));
  }
  const validity = max(a.min_validity_months, b.min_validity_months);
  if (validity !== undefined) out.min_validity_months = validity;
  const examAge = min(a.max_exam_age_months, b.max_exam_age_months);
  if (examAge !== undefined) out.max_exam_age_months = examAge;
  if (a.ascii_filenames_only === true || b.ascii_filenames_only === true) out.ascii_filenames_only = true;
  if (a.preserve_pades === true || b.preserve_pades === true) out.preserve_pades = true;
  return out;
}

export function strictestOf(all: readonly DocumentConstraints[]): DocumentConstraints {
  return all.reduce<DocumentConstraints>((acc, c) => strictest(acc, c), {});
}

/** `false` when two universities' format lists share no format: no single file can satisfy the slot. */
export function isSatisfiable(c: DocumentConstraints): boolean {
  return c.formats === undefined || c.formats.length > 0;
}

/** True iff `next` is stricter than `prev` on at least one dimension (a validated document may no longer qualify). */
export function tightens(prev: DocumentConstraints, next: DocumentConstraints): boolean {
  const merged = strictest(prev, next);
  return JSON.stringify(sortKeys(merged)) !== JSON.stringify(sortKeys(prev));
}

function sortKeys(c: DocumentConstraints): unknown {
  return Object.fromEntries(Object.entries(c).sort(([x], [y]) => x.localeCompare(y)));
}

const MIME_FORMAT: Readonly<Record<string, 'PDF' | 'JPEG' | 'PNG'>> = {
  'application/pdf': 'PDF',
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
};

export interface StoredDocumentFacts {
  readonly sizeBytes: number;
  readonly mime: string;
  /** From the validation report when the sandbox measured it; `undefined` = unknown (never a violation). */
  readonly pages: number | undefined;
  readonly expiresOn: string | undefined;
}

/**
 * Does an already-validated document still satisfy `c` as of `asOfMs`? Only facts that were measured count: an unknown
 * page count is not a violation, a known one above the limit is.
 */
export function documentSatisfies(doc: StoredDocumentFacts, c: DocumentConstraints, asOfMs: number): boolean {
  if (c.max_mb !== undefined && doc.sizeBytes > c.max_mb * 1_048_576) return false;
  if (c.max_pages !== undefined && doc.pages !== undefined && doc.pages > c.max_pages) return false;
  if (c.formats !== undefined && !c.formats.includes(MIME_FORMAT[doc.mime] ?? 'PDF')) return false;
  if (c.min_validity_months !== undefined && doc.expiresOn !== undefined) {
    const need = new Date(asOfMs);
    need.setUTCMonth(need.getUTCMonth() + c.min_validity_months);
    if (Date.parse(doc.expiresOn) < need.getTime()) return false;
  }
  return true;
}
