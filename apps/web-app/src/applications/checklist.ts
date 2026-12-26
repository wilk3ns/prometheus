import { ENTRIES, type CopyKey } from '@prometheus/copy/strings';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type { Application, Art9Consent, ChecklistLine, DocumentMime, DocumentPhase } from './api';
import { issueKeyOf } from './rules';

export { issueKeyOf, refusalKeyOf } from './rules';

/**
 * Pure rules of the workspace (no I/O): which phase a checklist line belongs to, which lines are health data (the Art. 9 gate), how a
 * reason code of the vault reads (COPY-U1 `doc.issue.*`), and the client's courtesy check of a picked file. The server stays the
 * authority on every one of them: a file the client lets through can still be refused, and an upload the client blocks never reaches it.
 */

/** Hard ceiling of one upload (contracts `MAX_UPLOAD_BYTES`, the presign and the `vault.document.size_bytes` CHECK). */
export const MAX_UPLOAD_BYTES = 15_728_640;
export const UPLOAD_MIMES: readonly DocumentMime[] = ['application/pdf', 'image/jpeg', 'image/png'];

export const PHASES: readonly DocumentPhase[] = ['SUBMISSION', 'POST_ADMISSION', 'ON_ARRIVAL'];

/** How a line's upload is offered. */
export type UploadGate =
  /** health data presented in person on arrival: never uploaded (`vault.health.on_arrival_no_upload`, the server refuses it too) */
  | 'IN_PERSON'
  /** health data before arrival: the un-prechecked COPY-U1 Art. 9 consent comes first */
  | 'ART9_CONSENT'
  | 'OPEN';

/**
 * The gate of a line from the SERVER's classification (`handling`, ENG-T7 M-Q B / R4c H-3): the client keeps no health mirror. HEALTH asks
 * for the un-prechecked Art. 9 consent, which the upload-url request then carries (the server refuses a HEALTH upload without it).
 */
export function uploadGateOf(line: Pick<ChecklistLine, 'handling'>): UploadGate {
  if (line.handling === 'IN_PERSON') return 'IN_PERSON';
  if (line.handling === 'NORMAL') return 'OPEN';
  // N-AC: HEALTH, or a handling this build does not know yet, asks for the Art. 9 consent (fail closed on the client too)
  return 'ART9_CONSENT';
}

/** The distinct COPY-U1 texts of a verdict's reasons (`keyOf`: a refusal's or a parked document's), in the server's order. */
export function issueKeys(
  reasons: readonly string[],
  keyOf: (reason: string) => CopyKey | null = issueKeyOf,
): {
  readonly keys: readonly CopyKey[];
  readonly unnamed: boolean;
} {
  const keys: CopyKey[] = [];
  let unnamed = false;
  for (const reason of reasons) {
    const key = keyOf(reason);
    if (key === null) unnamed = true;
    else if (!keys.includes(key)) keys.push(key);
  }
  return { keys, unnamed };
}

export type FileCheck =
  | { readonly ok: true; readonly mime: DocumentMime }
  | { readonly ok: false; readonly why: 'TYPE' | 'SIZE' | 'EMPTY' };

/** The courtesy check before anything is sent: type from the browser's own MIME of the pick, size from the File. Content is not read. */
export function checkFile(file: Pick<File, 'type' | 'size'>): FileCheck {
  if (!(UPLOAD_MIMES as readonly string[]).includes(file.type)) return { ok: false, why: 'TYPE' };
  if (file.size === 0) return { ok: false, why: 'EMPTY' };
  if (file.size > MAX_UPLOAD_BYTES) return { ok: false, why: 'SIZE' };
  return { ok: true, mime: file.type as DocumentMime };
}

/** Whether a line holds a health upload whose Art. 9 consent can be withdrawn (GDPR Art. 7(3)). */
export function holdsHealthFile(line: ChecklistLine): boolean {
  if (line.handling !== 'HEALTH') return false;
  if (line.document !== null) return true;
  return line.latest_document !== null && !consentWithdrawn(line.latest_document.reason_codes);
}

/** The student withdrew the consent of this upload: the file is erased and the line simply open again. */
export const consentWithdrawn = (reasons: readonly string[]): boolean =>
  reasons.includes('CONSENT_WITHDRAWN');

/** The lines of an application grouped by phase, each group in the server's order. */
export function byPhase(
  app: Application,
): ReadonlyArray<{ readonly phase: DocumentPhase; readonly lines: readonly ChecklistLine[] }> {
  return PHASES.map((phase) => ({
    phase,
    lines: app.checklist.filter((l) => l.phase === phase),
  })).filter((g) => g.lines.length > 0);
}

/** Counts the header states: how many mandatory SUBMISSION lines are done (validated or waived) of how many. */
export function submissionProgress(app: Application): { readonly done: number; readonly total: number } {
  const gating = app.checklist.filter((l) => l.is_mandatory && l.phase === 'SUBMISSION');
  return {
    done: gating.filter((l) => l.status === 'VALIDATED' || l.status === 'WAIVED').length,
    total: gating.length,
  };
}

/** The essay-like codes the vault reads as text (apps/core registry TEXT rows): their validated document can be reviewed. */
const ESSAY_CODES: ReadonlySet<string> = new Set(['MOTIVATION_LETTER', 'SOP', 'CV_RESUME']);
export const isEssay = (code: string): boolean => ESSAY_CODES.has(code);

/** The ordered timeline of an application (ENG-T7 M-B item 4); a status outside it (swap/closed) shows no step as current. */
export const TIMELINE: readonly string[] = [
  'PAID_RESOLVING_REQ',
  'COLLECTING_DOCS',
  'READY_TO_SUBMIT',
  'SUBMITTED',
  'DECISION_RECEIVED',
  'HANDED_OVER',
];

/** The index of the timeline step a status sits on (OPS_REVIEW_REQ sits on the first: the requirements are still being resolved). */
export function timelineIndex(status: string): number {
  if (status === 'OPS_REVIEW_REQ') return 0;
  return TIMELINE.indexOf(status);
}

/** SHA-256 of the picked file's bytes, lower-case hex (the confirm body); the bytes are read for this and for the upload only. */
export async function sha256Hex(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The Art. 9 consent of a HEALTH upload (R4c H-3): the COPY-U1 key, the SHA-256 of its text in the language it was shown and ticked in,
 * and that language; the server re-derives the hash from `@prometheus/copy` and refuses a mismatch (422 CONSENT_INVALID).
 */
export function art9ConsentFor(shown: UiLocale): Art9Consent {
  const key = 'vault.consent.art9_health_upload';
  const entry = ENTRIES[key];
  if (entry === undefined) throw new Error(`unknown copy key ${key}`);
  return { copy_key: key, copy_sha256: entry.sha256[shown], locale: shown };
}
