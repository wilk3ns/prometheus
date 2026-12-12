/**
 * The page-rate policy of the ops chat (ENG-T6 section 6 M1, architect C1 section 5.4), pure. A P0 always pages and is never counted. Every other page
 * is held back when its applicant was already paged in the last two hours (per-applicant rule, checked first) or when five pages already went out in the
 * current ten-minute window (global rule); what was held back is summed into ONE digest message per window.
 */
export const GLOBAL_WINDOW_MINUTES = 10;
export const GLOBAL_PAGE_LIMIT = 5;
export const APPLICANT_WINDOW_HOURS = 2;

export type ThrottleVerdict = 'SEND' | 'SUPPRESS';

export interface ThrottleFacts {
  readonly priority: string;
  /** An applicant page was already sent within the last `APPLICANT_WINDOW_HOURS`. */
  readonly applicantPagedRecently: boolean;
  /** Pages already sent in the current global window. */
  readonly globalSent: number;
}

export function throttleVerdict(f: ThrottleFacts): ThrottleVerdict {
  if (f.priority === 'P0') return 'SEND';
  if (f.applicantPagedRecently) return 'SUPPRESS';
  return f.globalSent >= GLOBAL_PAGE_LIMIT ? 'SUPPRESS' : 'SEND';
}

/** The digest line: two numbers and a UTC instant, nothing a student wrote (a fitness test pins the renderer to this shape). */
export function renderThrottleDigest(f: { readonly suppressed: number; readonly windowStart: Date }): string {
  const count = Number.isSafeInteger(f.suppressed) && f.suppressed >= 0 ? f.suppressed : 0;
  return `[DIGEST] ${count} alerts held back | window ${f.windowStart.toISOString().slice(0, 19)}Z`;
}
