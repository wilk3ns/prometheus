// Layout gates shared by the surface specs (ADR-S-T7-05/16): no horizontal overflow, and at most one Accessible Ember CTA in any viewport.
import type { Page } from '@playwright/test';

/** `scrollWidth - innerWidth` of the document (> 0 means the page scrolls sideways). */
export const overflowX = (page: Page): Promise<number> =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/**
 * Scrolls the whole page in half-viewport steps and returns, per position, how many visible `[data-cta="primary"]` elements intersect
 * the viewport (the one-spark rule, ENG-T7 1.1). Leaves the page scrolled back to the top.
 */
export async function countPrimaryCtasPerViewport(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const counts: number[] = [];
    const height = window.innerHeight;
    const last = Math.max(0, document.documentElement.scrollHeight - height);
    for (let y = 0; ; y = Math.min(last, y + height / 2)) {
      // instant: the landing sheet sets `scroll-behavior: smooth`, and a smooth scroll would still be at its start when measured
      window.scrollTo({ top: y, behavior: 'instant' });
      counts.push(
        [...document.querySelectorAll('[data-cta="primary"]')].filter((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < height;
        }).length,
      );
      if (y >= last) break;
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
    return counts;
  });
}
