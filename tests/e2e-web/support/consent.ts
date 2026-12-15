// First-paint check for regulated consent boxes (ENG-T7 1.1 item 2, legal/01 VÕS § 53(4) p 7¹; R2 MED-5): every `input[data-consent]`
// (ui-tokens `ConsentCheckbox`) must be unticked from the moment it enters the DOM until the person acts, on the first load and after a
// reload. An init script watches from the first byte: it records the state of each consent input as it is inserted (MutationObserver
// callbacks run before the next paint) and on every animation frame until the first trusted pointer or key event. Consent screens of
// M-A3/M-B3/M-B4 call `expectConsentUncheckedOnFirstPaint` for each of their pages.
import { expect, type Page } from '@playwright/test';

declare global {
  interface Window {
    __consent?: { seen: number; prechecked: string[] };
  }
}

const SELECTOR = 'input[data-consent]';

/** Installs the watcher on every document the page loads (call before the first `goto`). */
export async function watchConsentBoxes(page: Page): Promise<void> {
  await page.addInitScript((selector: string) => {
    const state = (window.__consent = { seen: 0, prechecked: [] as string[] });
    const known = new WeakSet<Element>();
    let acted = false;
    const describe = (input: HTMLInputElement): string =>
      input.labels?.[0]?.textContent?.trim().slice(0, 60) ?? input.id;
    const check = (): void => {
      if (acted) return;
      for (const input of document.querySelectorAll<HTMLInputElement>(selector)) {
        if (!known.has(input)) {
          known.add(input);
          state.seen += 1;
        }
        if (input.checked && !state.prechecked.includes(describe(input)))
          state.prechecked.push(describe(input));
      }
    };
    for (const type of ['pointerdown', 'keydown'])
      addEventListener(
        type,
        (event) => {
          if (event.isTrusted) {
            check();
            acted = true;
          }
        },
        { capture: true },
      );
    new MutationObserver(check).observe(document, { childList: true, subtree: true, attributes: true });
    const frame = (): void => {
      check();
      if (!acted) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, SELECTOR);
}

async function expectUnticked(page: Page, minimum: number): Promise<void> {
  await expect(page.locator(SELECTOR).first()).toBeAttached();
  // two frames after the boxes are attached: hydration and any effect that would tick them has run
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const state = await page.evaluate(() => window.__consent ?? { seen: 0, prechecked: ['watcher missing'] });
  expect(state.seen, 'consent boxes seen (a check that saw none proves nothing)').toBeGreaterThanOrEqual(
    minimum,
  );
  expect(state.prechecked, 'consent boxes ticked before the person acted').toEqual([]);
}

/**
 * Loads `url` and expects every consent box unticked from first paint (`minimum` boxes at least); then ticks one as the person would and
 * loads the page again, and expects them all unticked again (no restored or remembered tick).
 *
 * `reopen: 'navigate'` is for capability pages that scrub their own URL (pay. `/p/#<token>`): a reload would load the scrubbed address,
 * so the page is left (about:blank) and the original link opened again, which is what a parent re-tapping the link does.
 */
export async function expectConsentUncheckedOnFirstPaint(
  page: Page,
  url: string,
  minimum = 1,
  options: { readonly reopen?: 'reload' | 'navigate' } = {},
): Promise<void> {
  await watchConsentBoxes(page);
  await page.goto(url);
  await expectUnticked(page, minimum);
  await page.locator(SELECTOR).first().check();
  if (options.reopen === 'navigate') {
    await page.goto('about:blank');
    await page.goto(url);
  } else await page.reload();
  await expectUnticked(page, minimum);
}
