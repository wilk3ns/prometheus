/**
 * Display formatting of the server's figures (ADR-S-T7-04: no client money maths). A money figure is the server's integer cents, shown
 * with its currency; nothing here adds, splits or converts an amount. The two input parsers turn what an operator TYPED into the integer
 * unit the route takes, digit by digit (no floating point), and refuse anything else.
 */
const EUR = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' });
const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const INT = new Intl.NumberFormat('en-US');

export const eur = (cents: number | null | undefined): string =>
  cents == null ? '—' : EUR.format(cents / 100);
export const usd = (amount: number | null | undefined): string => (amount == null ? '—' : USD.format(amount));
export const usdMicros = (micros: number | null | undefined): string =>
  micros == null ? '—' : USD.format(micros / 1_000_000);
export const int = (n: number | null | undefined): string => (n == null ? '—' : INT.format(n));

/** `2026-12-14 09:05 UTC` (the back-office reads every instant in UTC, as the audit log stores it). */
export function utc(iso: string | null | undefined): string {
  if (iso == null) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** A duration in seconds, in the largest whole unit: `45s`, `12m`, `5h`, `3d`. */
export function age(seconds: number | null | undefined): string {
  if (seconds == null) return '—';
  if (seconds < 60) return `${String(Math.max(0, Math.floor(seconds)))}s`;
  if (seconds < 3600) return `${String(Math.floor(seconds / 60))}m`;
  if (seconds < 86_400) return `${String(Math.floor(seconds / 3600))}h`;
  return `${String(Math.floor(seconds / 86_400))}d`;
}

/** Whole days from `now` to an instant (negative once it has passed), or `null` without one. */
export function daysUntil(iso: string | null, now: Date = new Date()): number | null {
  if (iso === null) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.floor((t - now.getTime()) / 86_400_000);
}

/**
 * The LAST 8 characters of an id: the server's ids are UUIDv7, whose first characters are a timestamp, so two rows made in the same instant
 * share their prefix (an applicant and its applications do); the tail tells them apart.
 */
export const idTail = (id: string | null | undefined): string => (id == null ? '—' : `…${id.slice(-8)}`);

/** The first 8 characters of an id, for a table cell (the full id is in the row's title and its drawer). */
export const shortId = (id: string | null | undefined): string => (id == null ? '—' : id.slice(0, 8));

/** `12`, `12.5`, `12.50` euros -> 1250 cents; anything else (sign, exponent, a third decimal) -> `null`. */
export function parseEurToCents(text: string): number | null {
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (m === null) return null;
  const whole = Number(m[1]);
  const frac = Number((m[2] ?? '').padEnd(2, '0'));
  return whole * 100 + frac;
}

/** `75`, `75.5`, `75.123456` dollars -> micro-dollars (the channel-spend unit); anything else -> `null`. */
export function parseUsdToMicros(text: string): number | null {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (m === null) return null;
  const whole = Number(m[1]);
  const frac = Number((m[2] ?? '').padEnd(6, '0'));
  return whole * 1_000_000 + frac;
}

export const isUuid = (s: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.trim());

/** A fresh client id (a refund request id, a proposal id) and every mutation's Idempotency-Key. */
export const newId = (): string => crypto.randomUUID();
