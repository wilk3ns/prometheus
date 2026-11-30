/**
 * `<18` rule of the 15s Profile Gate (ENG-T3 §3.3 step 2). Must agree EXACTLY with the SQL backstop
 * `chk_completed_minor_ack`: an applicant is an adult on UTC day D iff
 *   dob <= ((completed_at AT TIME ZONE 'UTC')::date - INTERVAL '18 years')
 * PostgreSQL subtracts the interval field-wise and clamps the day to the target month's length
 * (2026-02-28 - 18 years = 2008-02-28; 2024-02-29 - 18 years = 2006-02-28). The fast-check property IT compares this
 * function with the SQL expression on random instants.
 */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const pad = (n: number, w: number): string => String(n).padStart(w, '0');

/** The latest date of birth that is an adult on the UTC calendar day of `nowUtc` (PostgreSQL semantics). */
export function adultCutoffDate(nowUtc: Date): string {
  const y = nowUtc.getUTCFullYear() - 18;
  const m = nowUtc.getUTCMonth() + 1;
  const d = Math.min(nowUtc.getUTCDate(), daysInMonth(y, m));
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
}

/** `dob` is an ISO `YYYY-MM-DD` calendar date. */
export function isMinor(dob: string, nowUtc: Date): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) throw new RangeError('dob must be YYYY-MM-DD');
  return dob > adultCutoffDate(nowUtc);
}
