import { assertSafeArchivePath } from './zip-layout.js';

/**
 * Pure rules of the Stage 8 Clean Handover ZIP (ENG-T6 M-A4, F-16): which paths an archive may carry, how big it may be, and how long it
 * may live. No I/O, no clock.
 */

/** The archive is at most 150 MiB (the `vault.handover_export.size_bytes` CHECK says the same). */
export const HANDOVER_MAX_BYTES = 157_286_400;
/** An export lives at most 24 h (HUMAN-1; the `chk_handover_export_ttl` CHECK says the same). */
export const HANDOVER_TTL_MS = 24 * 3_600_000;
/** The signed download link lives at most 5 minutes. */
export const HANDOVER_LINK_TTL_SECONDS = 300;
/** A document whose own clock ends sooner than this is not worth exporting: the archive would outlive its source by the link time alone. */
export const HANDOVER_MIN_REMAINING_MS = 10 * 60_000;
/** Per applicant per hour. */
export const HANDOVER_ARCHIVES_PER_HOUR = 3;

const EXTENSION: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

/** Lowercase `[a-z0-9-]`, at most 48 characters: a Wiki code or a season code never reaches a path any other way. */
export function asciiSlug(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug === '' ? 'item' : slug;
}

export const archiveRoot = (season: string): string => `prometheus-handover-${asciiSlug(season)}`;

/**
 * `prometheus-handover-<season>/<slug(requirement code)>-<first 8 of the id>.<ext>` (Zip-Slip defence: the applicant's own filename is never
 * read, and the path is asserted safe before it can reach a header).
 */
export function documentPath(
  season: string,
  requirementCode: string,
  documentId: string,
  mime: string,
  idLength = 8,
): string {
  const id8 = documentId.replace(/-/g, '').slice(0, idLength);
  return assertSafeArchivePath(
    `${archiveRoot(season)}/${asciiSlug(requirementCode)}-${id8}.${EXTENSION[mime] ?? 'bin'}`,
  );
}

export function blueprintPath(season: string, applicationId: string): string {
  return assertSafeArchivePath(
    `${archiveRoot(season)}/blueprint-${applicationId.replace(/-/g, '').slice(0, 8)}.json`,
  );
}

/** The object key of an archive in the `exports` bucket (matches `^export/[0-9a-f-]{36}/[a-z0-9._-]{1,128}$`). */
export const exportObjectKey = (exportId: string, season: string): string =>
  `export/${exportId}/${archiveRoot(season)}.zip`;

/**
 * When an export must be gone (F-16): 24 h after it was made, and never later than the earliest clock of a document it contains. `null`: a
 * document it contains would be purged before the link could be used (the caller leaves that document out).
 */
export function exportExpiresAt(
  createdAt: Date,
  includedPurgeAfter: ReadonlyArray<Date | null>,
): Date | null {
  let end = createdAt.getTime() + HANDOVER_TTL_MS;
  for (const p of includedPurgeAfter) if (p !== null) end = Math.min(end, p.getTime());
  if (end - createdAt.getTime() < HANDOVER_MIN_REMAINING_MS) return null;
  return new Date(end);
}
