// Layout gates shared by the surface specs (ADR-S-T7-05/16): no horizontal overflow, and at most one Accessible Ember CTA in any viewport.
import type { Page } from '@playwright/test';

/** `scrollWidth - innerWidth` of the document (> 0 means the page scrolls sideways). */
export const overflowX = (page: Page): Promise<number> =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/**
 * The deepest elements whose box ends past the viewport's right edge (tag#id.class and px past), for an overflow assertion's message:
 * a failing width check names what sticks out instead of only by how much.
 */
export const overflowCulprits = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const edge = document.documentElement.clientWidth;
    const out: string[] = [];
    for (const el of document.body.querySelectorAll('*')) {
      const right = el.getBoundingClientRect().right;
      if (right <= edge + 0.5) continue;
      // only the innermost: a child that also sticks out explains its parent
      if ([...el.children].some((c) => c.getBoundingClientRect().right > edge + 0.5)) continue;
      const cls =
        typeof el.className === 'string' && el.className !== ''
          ? `.${el.className.trim().split(/\s+/).join('.')}`
          : '';
      out.push(
        `${el.tagName.toLowerCase()}${el.id === '' ? '' : `#${el.id}`}${cls} +${String(Math.round(right - edge))}px`,
      );
      if (out.length === 5) break;
    }
    // text that runs past its own box (an unbreakable word in a narrow column) widens the page while no element box does
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null && out.length < 5; node = walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const right = range.getBoundingClientRect().right;
      const parent = node.parentElement;
      if (right <= edge + 0.5 || parent === null) continue;
      const cls =
        typeof parent.className === 'string' && parent.className !== ''
          ? `.${parent.className.trim().split(/\s+/).join('.')}`
          : '';
      out.push(
        `text in ${parent.tagName.toLowerCase()}${cls} "${(node.textContent ?? '').trim().slice(0, 40)}" +${String(Math.round(right - edge))}px`,
      );
    }
    return out;
  });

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
