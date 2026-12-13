/**
 * Money and time DISPLAY for pay. (ADR-S-T7-04: no client money maths). Every amount is the server's integer euro cents (or its integer
 * `approx_azn`), turned into text digit by digit: no float, no rounding, no sum, no conversion. The server owns every total.
 */

/** `25920` -> `259.20`; `-2880` -> `-28.80`. The format of the COPY-U1 `{total_eur}` placeholder (core `eurAmount`). */
export function eurAmount(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new TypeError('euro cents must be an integer');
  const sign = cents < 0 ? '-' : '';
  const digits = String(Math.abs(cents)).padStart(3, '0');
  return `${sign}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** `25920` -> `€259.20`; a negative amount keeps its sign in front of the symbol (`-€28.80`). */
export function eur(cents: number): string {
  const text = eurAmount(cents);
  return text.startsWith('-') ? `-€${text.slice(1)}` : `€${text}`;
}

/** Whole seconds until `expiresAt` (never negative). */
export function secondsLeft(expiresAt: string, now: number): number {
  return Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000));
}

/** `85278` -> `23:41:18` (the calm TTL pill, ux/01 §2.2 Block 1). */
export function clock(seconds: number): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(Math.floor(seconds / 3600))}:${two(Math.floor((seconds % 3600) / 60))}:${two(seconds % 60)}`;
}

/** `7200` -> `€72`; `7250` -> `€72.50`: whole euros without the `.00` (the mockup's per-university fee), digits only, no arithmetic. */
export function eurWhole(cents: number): string {
  const text = eur(cents);
  return text.endsWith('.00') ? text.slice(0, -3) : text;
}
