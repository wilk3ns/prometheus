import { ApiError } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import type { AuditDraft } from '../domain/audit.js';
import { sha256Hex } from '@prometheus/kernel';
import { auditState } from '../domain/audit.js';
import { maskEmail, maskName } from '../domain/masking.js';
import type { ApplicantListQuery, ApplicantSearch, DirectoryReadPort } from './directory-ports.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const APPLICANT_LIST_DEFAULT_PAGE = 25;
export const APPLICANT_LIST_MAX_PAGE = 100;
/** A name is searched by its beginning only, and only from this many characters (R1: a one- or two-letter probe is what makes a letter-by-letter oracle cheap). */
export const NAME_PREFIX_MIN_CHARS = 3;
/** A page of a search (by e-mail or name prefix) is at most this many rows: it is a lookup, not a way to dump the directory. */
export const APPLICANT_SEARCH_MAX_ROWS = 25;

/**
 * The two keys of the directory search, built in the composition (the identity pepper and the audit key never reach the admin plane as secrets): `emailHmac` is the `email_canonical_hmac` of the identity module
 * for a CANONICAL e-mail, `queryDigest` a keyed HMAC of a normalised query under the audit key (the same query always gives the same digest, so repeated probing is visible in the log without the text).
 */
export interface DirectorySearchKeys {
  canonicalEmail(raw: string): string;
  emailHmac(canonicalEmail: string): string;
  queryDigest(kind: ApplicantSearch['kind'], normalisedQuery: string): string;
}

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
 * of rows, never the query text (an operator who types a student's e-mail must not write it into the log) but a keyed digest of it, so a repeated probe is visible.
 */
export class ApplicantDirectoryService {
  constructor(
    private readonly directory: DirectoryReadPort,
    private readonly keys: DirectorySearchKeys,
  ) {}

  /** The one place a typed query becomes a lookup: an id, an exact e-mail (by its keyed HMAC) or a name prefix; anything else is a 400, never a scan. */
  private search(text: string): { readonly search: ApplicantSearch; readonly normalised: string } {
    const q = text.normalize('NFKC').trim().toLowerCase();
    if (UUID.test(q)) return { search: { kind: 'ID', id: q }, normalised: q };
    if (q.includes('@')) {
      const canonical = this.keys.canonicalEmail(q);
      return { search: { kind: 'EMAIL', emailHmac: this.keys.emailHmac(canonical) }, normalised: canonical };
    }
    if (q.length < NAME_PREFIX_MIN_CHARS)
      throw new ApiError('VALIDATION_FAILED', `a name search needs ${NAME_PREFIX_MIN_CHARS} characters`);
    return { search: { kind: 'NAME_PREFIX', prefix: q }, normalised: q };
  }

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
    const typed = input.q === undefined ? undefined : this.search(input.q);
    const limit =
      typed !== undefined && typed.search.kind !== 'ID'
        ? Math.min(input.limit, APPLICANT_SEARCH_MAX_ROWS)
        : input.limit;
    const query: ApplicantListQuery = {
      search: typed?.search,
      status: input.status,
      fetch: limit + 1,
      after,
    };
    const fetched = await this.directory.applicants(tx, query);
    const page = fetched.slice(0, limit);
    const last = page.at(-1);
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
        next_cursor: fetched.length > limit && last !== undefined ? encodeCursor(last) : null,
      },
      audit: {
        action: 'APPLICANT_DIRECTORY_SEARCHED',
        targetType: 'APPLICANT_DIRECTORY',
        targetId: 'VIEW:applicants.directory',
        after: auditState({
          query_kind: typed?.search.kind ?? 'NONE',
          // a keyed digest of the normalised query, never the text: the same probe repeated shows as the same value (the hash of the HMAC keeps the audit's typed `_sha256` shape)
          query_sha256:
            typed === undefined
              ? null
              : sha256Hex(this.keys.queryDigest(typed.search.kind, typed.normalised)),
          status_filtered: input.status !== undefined,
          result_count: page.length,
        }),
        reason: 'directory read (masked identities)',
      },
    };
  }
}
