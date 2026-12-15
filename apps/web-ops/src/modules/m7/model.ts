/**
 * The pure side of the Looking Glass view (docs/08 Module 7, docs/11): the replay trail stamps and the loop note codes. The heatmap and the
 * health strip are drawn as the mockup draws them and are not measured yet (R5a H-3R).
 */

/** A signal's offset from the event, `−mm:ss` / `+mm:ss` (the mockup's Pre-Friction trail stamps). */
export function offsetStamp(signalAt: string, eventAt: string): string {
  const ms = Date.parse(signalAt) - Date.parse(eventAt);
  if (!Number.isFinite(ms)) return '—';
  const s = Math.round(Math.abs(ms) / 1000);
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${ms < 0 ? '−' : '+'}${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

/** Studio note codes for closing a feedback loop ([ASSUMPTION]: docs/11 names no closed set; the server accepts any CODE and logs it). */
export const LOOP_NOTE_CODES = [
  'FIXED_IN_PRODUCT',
  'WIKI_CORRECTED',
  'PROMPT_ADJUSTED',
  'EXPECTED_BEHAVIOUR',
  'NOT_REPRODUCIBLE',
  'DUPLICATE_FEEDBACK',
] as const;
