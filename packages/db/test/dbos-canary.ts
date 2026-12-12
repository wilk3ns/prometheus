import { randomBytes } from 'node:crypto';

/**
 * PII canary scanner of the durable engine's tables (ENG-T6 TECH_CONSULT-18 1.4, G9). `dbos_core` survives the U-2 erasure of an
 * applicant, so after U-2 NOTHING an applicant typed may be found in it, in any column, in any form:
 *  (a) VALUE canaries of a synthetic canary applicant, case-insensitive, raw / JSON-escaped / base64;
 *  (b) KEY scan: any JSON key of a snapshot, name, contact, identity or extracted-text field (superjson envelopes included);
 *  (c) allowed: UUIDs of erased entities.
 * Tables and columns are DISCOVERED from `information_schema.columns` (every text / varchar / json / jsonb / bytea column), never
 * listed, so a table or column DBOS adds is scanned too. `exec` runs one SQL statement as a superuser or the schema owner and returns
 * psql `-At` output; every value is read base64-encoded, so a newline or a pipe inside a value can never confuse the parser.
 */
export type SqlExec = (sql: string) => string;

export interface DbosHit {
  readonly table: string;
  readonly column: string;
  readonly kind: 'VALUE' | 'KEY';
  /** The canary label or the offending key: never the matched value itself. */
  readonly what: string;
}

export const FORBIDDEN_KEY =
  /^(citizenship_country|residence_country|diploma_country|diploma_type|diploma_status|gpa_normalized_100|math_grade_100|prior_field_code|prior_instruction_language|years_of_schooling|exams|is_minor|expected_diploma_month|snapshot|full_name|first_name|last_name|name_latin|email|phone|dob|date_of_birth|mrz|mrz_lines|document_number|passport_number|fin|extracted_text|content|text|nodeKey|expiresOn|expires_on|expiresOnMs|expiry_date)$/;

/**
 * `expiry` is the key of the durable verdict (`{ status: 'VALIDATED', expiry: 'PARKED' | 'NONE' }`, TC-22 TQ4): it is forbidden unless its
 * value is one of those two enum words, so a date under that key is still found.
 */
export const EXPIRY_KEY_OK_VALUE = /^(PARKED|NONE)$/;

/** The synthetic applicant a canary run drives through the workflows. Every value is distinctive and random where it can be. */
export interface CanaryApplicant {
  readonly fullName: string;
  readonly email: string;
  readonly phone: string;
  readonly fin: string;
  readonly passport: string;
  readonly dob: string;
  /** The passport validity date the model reads (TC-22 TQ4): it lives in `vault.document.expires_on`, never in `dbos_core`. */
  readonly passportExpiry: string;
  readonly gpa: string;
  readonly mrzLines: readonly [string, string];
}

const digits = (n: number): string => Array.from(randomBytes(n), (b) => String(b % 10)).join('');
const alnum = (n: number): string =>
  Array.from(randomBytes(n), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

export function makeCanaryApplicant(): CanaryApplicant {
  const passport = `C${digits(8)}`;
  return {
    fullName: 'Zqcanaryx Vqcanaryy',
    email: `canary.${alnum(8).toLowerCase()}@example.test`,
    phone: `+99450${digits(7)}`,
    fin: alnum(7),
    passport,
    dob: '1987-11-23',
    passportExpiry: '2031-04-17',
    gpa: '87.31',
    mrzLines: [
      `P<AZEZQCANARYX<<VQCANARYY<<<<<<<<<<<<<<<<<<<`,
      `${passport}0AZE8711232F3104176<<<<<<<<<<<<<<06`,
    ],
  };
}

/** `YYYY-MM-DD` as the MRZ writes it, `YYMMDD`. */
const mrzDate = (iso: string): string => iso.slice(2).replaceAll('-', '');

const labelled = (c: CanaryApplicant): Readonly<Record<string, string>> => ({
  name: c.fullName,
  surname: c.fullName.split(' ').at(-1) ?? c.fullName,
  email: c.email,
  phone: c.phone,
  fin: c.fin,
  passport: c.passport,
  dob: c.dob,
  expiry: c.passportExpiry,
  expiryMrz: mrzDate(c.passportExpiry),
  expiryMs: String(Date.parse(`${c.passportExpiry}T00:00:00Z`)),
  gpa: c.gpa,
  mrz1: c.mrzLines[0],
  mrz2: c.mrzLines[1],
});

/** raw, JSON-escaped and base64 (padded and unpadded) forms of a canary, lower-cased for a case-insensitive match. */
export const formsOf = (value: string): string[] => {
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  return [value, JSON.stringify(value).slice(1, -1), b64, b64.replace(/=+$/, '')].map((f) => f.toLowerCase());
};

const IDENT = /^[a-z_][a-z0-9_]*$/;
const BS = String.fromCharCode(92);
const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** POSIX regex of a forbidden JSON key as it appears in stored text, plain (`"key":`) or escaped inside a JSON string (`\\"key\\":`). */
const KEY_SQL = `(${BS}${BS})?"(${FORBIDDEN_KEY.source.slice(2, -2)})(${BS}${BS})?"[[:space:]]*:`;
/**
 * A needle made only of digits (the MRZ form of the passport validity date, the epoch milliseconds) is a short digit run, and `dbos_core` is full of other digit
 * runs: epoch-millisecond timestamps (13 digits, ~1 in 3 per million for any 6 digits) and the hex of UUIDs and SHA-256 digests. So such a needle is matched as a
 * WHOLE number only: not inside a longer run of digits, with at most one trailing check digit (an MRZ date field is followed by its check digit: `3104176`), and not
 * inside a UUID or a hex digest, which are identifiers, never a typed date. A non-digit needle (a name, an e-mail, a passport number, an MRZ line) keeps the plain
 * substring match: those are never a coincidence.
 */
const IDENTIFIER_NOISE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32,}';
/** `expiry` as a key whose value is NOT one of the verdict's enum words (a Postgres ARE negative lookahead). */
const EXPIRY_KEY_SQL = `(${BS}${BS})?"(expiry)(${BS}${BS})?"[[:space:]]*:(?![[:space:]]*(${BS}${BS})?"(${EXPIRY_KEY_OK_VALUE.source.slice(2, -2)})(${BS}${BS})?")`;

/**
 * Scans every text-like column of every `dbos_core` table; returns the hits (an empty list is the pass). The matching runs INSIDE
 * Postgres (one statement over every discovered column), so a large `dbos_core` never has to cross the wire: only
 * (table, column, kind, label) rows come back.
 */
export function scanDbosCore(exec: SqlExec, canaries: readonly CanaryApplicant[]): DbosHit[] {
  const columns = exec(
    `SELECT table_name || ' ' || column_name || ' ' || data_type FROM information_schema.columns
      WHERE table_schema = 'dbos_core' AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'bytea')
      ORDER BY table_name, ordinal_position`,
  )
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => l.split(' '));
  const needleRows = canaries
    .flatMap((c) => Object.entries(labelled(c)))
    .flatMap(([label, value]) => formsOf(value).map((form) => `(${quote(label)}, ${quote(form)})`));
  const sources: string[] = [];
  for (const [table, column, type] of columns) {
    if (table === undefined || column === undefined || type === undefined) continue;
    if (!IDENT.test(table) || !IDENT.test(column)) throw new RangeError('unexpected identifier in dbos_core');
    const text = type === 'bytea' ? `encode("${column}", 'escape')` : `"${column}"::text`;
    sources.push(
      `SELECT '${table}' AS t, '${column}' AS c, ${text} AS v FROM dbos_core."${table}" WHERE "${column}" IS NOT NULL`,
    );
  }
  if (sources.length === 0) return [];
  // one statement, one CTE each for the values, the needles and the key regex (a statement per column would exceed the OS command line)
  const needles = needleRows.length > 0 ? needleRows.join(', ') : `('', '')`;
  const statement = `WITH vals(t, c, v) AS (${sources.join(' UNION ALL ')}),
    n(label, form) AS (VALUES ${needles}),
    k(re) AS (SELECT ${quote(KEY_SQL)}::text UNION ALL SELECT ${quote(EXPIRY_KEY_SQL)}::text)
    SELECT t || ' ' || c || ' KEY ' || coalesce((regexp_match(v, re))[2], '') FROM vals, k WHERE v ~ re
    UNION
    SELECT t || ' ' || c || ' VALUE ' || label FROM vals JOIN n ON n.form <> '' AND (
      CASE WHEN n.form ~ '^[0-9]+$'
           THEN regexp_replace(lower(vals.v), ${quote(IDENTIFIER_NOISE)}, ' ', 'g') ~ ('(^|[^0-9])' || n.form || '[0-9]?([^0-9]|$)')
           ELSE position(n.form in lower(vals.v)) > 0 END)
    ORDER BY 1`;
  return exec(statement)
    .split('\n')
    .filter((l) => l !== '')
    .map((l): DbosHit => {
      const [table = '', column = '', kind = '', ...what] = l.split(' ');
      return { table, column, kind: kind === 'KEY' ? 'KEY' : 'VALUE', what: what.join(' ') };
    });
}
