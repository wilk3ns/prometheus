/**
 * The age of the malware signatures (T8 P6-4). clamd answers `VERSION` with `ClamAV <engine>/<database version>/<database build time, UTC>`; the deployment warns when the database is older than
 * {@link SIGNATURE_WARN_AFTER_DAYS} and pages when it is older than {@link SIGNATURE_PAGE_AFTER_DAYS}. One definition, read by the core's alert and by `selfhost:status`. Pure.
 */
export const SIGNATURE_WARN_AFTER_DAYS = 3;
export const SIGNATURE_PAGE_AFTER_DAYS = 7;

export interface SignatureDatabase {
  /** The daily database number. */
  readonly version: number;
  readonly builtAt: Date;
}

const VERSION_REPLY =
  /^ClamAV \S+\/(\d{1,9})\/[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `undefined` for anything else: an engine with no database answers only `ClamAV <engine>`, and untrusted text is never guessed at. */
export function parseClamdVersion(reply: string): SignatureDatabase | undefined {
  const match = VERSION_REPLY.exec(reply.replace(/\0/g, '').trim());
  if (match === null) return undefined;
  const [, version, month, day, hour, minute, second, year] = match;
  const monthIndex = MONTHS.indexOf(month ?? '');
  if (monthIndex === -1) return undefined;
  const builtAt = new Date(
    Date.UTC(Number(year), monthIndex, Number(day), Number(hour), Number(minute), Number(second)),
  );
  return { version: Number(version), builtAt };
}

export type SignatureAgeLevel = 'CURRENT' | 'WARN' | 'PAGE';

/** Whole days since the build; `WARN` past three days, `PAGE` past seven. */
export function signatureAge(
  builtAt: Date,
  now: Date,
): { readonly days: number; readonly level: SignatureAgeLevel } {
  const ms = now.getTime() - builtAt.getTime();
  const day = 86_400_000;
  const level =
    ms > SIGNATURE_PAGE_AFTER_DAYS * day ? 'PAGE' : ms > SIGNATURE_WARN_AFTER_DAYS * day ? 'WARN' : 'CURRENT';
  return { days: Math.max(0, Math.floor(ms / day)), level };
}
