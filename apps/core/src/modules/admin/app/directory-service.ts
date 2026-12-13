import { ApiError } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import type { AuditDraft } from '../domain/audit.js';
import { auditState } from '../domain/audit.js';
import { maskEmail, maskName } from '../domain/masking.js';
import type { ApplicantListQuery, DirectoryReadPort } from './directory-ports.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const APPLICANT_LIST_DEFAULT_PAGE = 25;
export const APPLICANT_LIST_MAX_PAGE = 100;

/** The keyset cursor of the applicant list: `base64url(JSON{c: created_at ISO, i: id})`. Opaque to the client; a forged one is a 400, never a query error. */
function encodeCursor(row: { readonly createdAt: Date; readonly id: string }): string {
  return Buffer.from(JSON.stringify({ c: row.createdAt.toISOString(), i: row.id })).toString('base64url');
}

function decodeCursor(cursor: string): { readonly createdAt: Date; readonly id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: unknown;
      i?: unknown;
    };
    if (typeof parsed.c !== 'string' || typeof parsed.i !== 'string' || !UUID.test(parsed.i))
      throw new Error('shape');
    const createdAt = new Date(parsed.c);
    if (Number.isNaN(createdAt.getTime())) throw new Error('date');
    return { createdAt, id: parsed.i };
  } catch {
    throw new ApiError('VALIDATION_FAILED', 'cursor is invalid');
  }
}

/**
 * `GET /api/v1/admin/applicants` (M3's entry point): a keyset-paged, searchable directory of students. Every row is a MASKED identity (docs/08 section 4 "Default PII Masking": the first letter of each word,
 * the first letter of the e-mail's local part and host); the unmasked file is the 360 view behind a break-glass grant. The audit row of a search names the KIND of the query and the count
 * of rows, never the query text (an operator who types a student's e-mail must not write it into the log).
 */
export class ApplicantDirectoryService {
  constructor(private readonly directory: DirectoryReadPort) {}

  async list(
    tx: TxScope,
    input: {
      readonly q?: string | undefined;
      readonly status?: string | undefined;
      readonly limit: number;
      readonly cursor?: string | undefined;
    },
  ): Promise<{ readonly result: unknown; readonly audit: AuditDraft }> {
    const after = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
    const query: ApplicantListQuery = {
      q: input.q,
      status: input.status,
      fetch: input.limit + 1,
      after,
    };
    const fetched = await this.directory.applicants(tx, query);
    const page = fetched.slice(0, input.limit);
    const last = page.at(-1);
    const kind = input.q === undefined ? 'NONE' : UUID.test(input.q.trim()) ? 'ID' : 'TEXT';
    return {
      result: {
        applicants: page.map((a) => ({
          applicant_id: a.id,
          name: maskName(a.fullNameLatin),
          email: maskEmail(a.personalEmail),
          status: a.status,
          citizenship_country: a.citizenshipCountry,
          residence_country: a.residenceCountry,
          preferred_language: a.preferredLanguage,
          profile_completed: a.profileCompleted,
          applications_count: a.applicationsCount,
          created_at: a.createdAt.toISOString(),
        })),
        next_cursor: fetched.length > input.limit && last !== undefined ? encodeCursor(last) : null,
      },
      audit: {
        action: 'APPLICANT_DIRECTORY_SEARCHED',
        targetType: 'APPLICANT_DIRECTORY',
        targetId: 'VIEW:applicants.directory',
        after: auditState({
          query_kind: kind,
          status_filtered: input.status !== undefined,
          result_count: page.length,
        }),
        reason: 'directory read (masked identities)',
      },
    };
  }
}
