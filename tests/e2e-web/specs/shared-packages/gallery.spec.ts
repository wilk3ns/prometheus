// M-0.3 real-browser check of the shared packages (ui-tokens primitives, FeedbackWhisper, Parent Pulse) on the test-only gallery, in
// Chromium under the strict app CSP (`script-src 'self'; style-src 'self'`). The guard fails any console error, CSP violation, off-origin
// request or client storage; axe runs WCAG 2.1 A/AA (incl. colour contrast) on every interactive state, in az, ru and en.
import { expectConsentUncheckedOnFirstPaint } from '../../support/consent.ts';
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';

const LOCALES = ['az', 'ru', 'en'] as const;
const WIDTHS = [390, 768, 1440] as const;
const SHOTS = process.env['GALLERY_SCREENSHOTS'] === '1';
const WHISPER = 'div[role="region"]';

for (const locale of LOCALES) {
  test.describe(`shared packages (${locale})`, () => {
    for (const width of WIDTHS) {
      test(`renders without overflow and passes axe at ${String(width)} px`, async ({ page, axe }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(url(PORT.gallery, `/?lang=${locale}`));
        // both whispers have answered eligibility (the gallery's sections are regions too: target the whisper's own element)
        await expect(page.locator(WHISPER)).toHaveCount(2);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, 'horizontal overflow').toBeLessThanOrEqual(0);
        await expect(page.locator('[data-cta="primary"]')).toHaveCount(1);
        await axe(page);
        if (SHOTS)
          await page.screenshot({
            path: `test-results/gallery-${locale}-${String(width)}.png`,
            fullPage: true,
          });
      });
    }

    test('switches the script per locale (Inter for az/ru, Plus Jakarta Sans for en)', async ({ page }) => {
      await page.goto(url(PORT.gallery, `/?lang=${locale}`));
      const family = await page.evaluate(() => getComputedStyle(document.documentElement).fontFamily);
      expect(family.startsWith(locale === 'en' ? '"Plus Jakarta Sans"' : 'Inter')).toBe(true);
    });

    test('whisper: keyboard-only Layer 1 -> Layer 2 -> send, accessible in every state', async ({
      page,
      axe,
    }) => {
      await page.setViewportSize({ width: 390, height: 900 });
      await page.goto(url(PORT.gallery, `/?lang=${locale}`));
      const whisper = page.locator(WHISPER).first();
      const negative = whisper.getByRole('button', { expanded: false });
      await negative.focus();
      await expect(negative).toBeFocused();
      expect(await negative.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
      await page.keyboard.press('Enter');
      const firstChip = whisper.getByRole('group').getByRole('button').first();
      await expect(firstChip).toBeFocused();
      await page.keyboard.press('Space');
      await expect(firstChip).toHaveAttribute('aria-pressed', 'true');
      await axe(page);
      if (SHOTS) await whisper.screenshot({ path: `test-results/whisper-l2-${locale}.png` });
      await page.keyboard.press('Escape');
      await expect(negative).toBeFocused();
      await expect(whisper.getByRole('group')).toHaveCount(0);
      await page.keyboard.press('Enter');
      await whisper.getByRole('button').last().click();
      await expect(whisper.getByRole('status')).toBeVisible();
      await expect(whisper.getByRole('status')).toBeFocused();
      await axe(page);
    });

    test('parent pulse: 48 px scale, zero Ember, issue path accessible', async ({ page, axe }) => {
      await page.setViewportSize({ width: 390, height: 900 });
      await page.goto(url(PORT.gallery, `/?lang=${locale}`));
      const pulse = page
        .locator('section', { has: page.getByRole('group', { name: /Sizin|Вас|completely clear/ }) })
        .last();
      const scale = pulse.getByRole('group').first().getByRole('button');
      await expect(scale).toHaveCount(3);
      for (const box of await scale.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height)))
        expect(box).toBeGreaterThanOrEqual(48);
      await scale.nth(2).click();
      await expect(pulse.getByRole('textbox')).toBeVisible();
      const ember = await pulse.evaluate((root) => {
        const emberCta = 'rgb(201, 68, 8)';
        return [...root.querySelectorAll('*')].filter((el) => {
          const s = getComputedStyle(el);
          return s.backgroundColor === emberCta || s.borderTopColor === emberCta || s.color === emberCta;
        }).length;
      });
      expect(ember, 'Ember on the Parent Pulse').toBe(0);
      await axe(page);
      if (SHOTS) await pulse.screenshot({ path: `test-results/pulse-l2-${locale}.png` });
    });

    test('dialog: modal from the keyboard, Escape closes, focus returns', async ({ page, axe }) => {
      await page.goto(url(PORT.gallery, `/?lang=${locale}`));
      const opener = page.getByRole('button', { name: 'Open dialog' });
      await opener.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Confirm refund' });
      await expect(dialog).toBeVisible();
      expect(await dialog.evaluate((el) => el.matches(':modal'))).toBe(true);
      await page.keyboard.press('Tab');
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
      await axe(page);
      if (SHOTS && locale === 'az') await page.screenshot({ path: 'test-results/dialog-az.png' });
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(opener).toBeFocused();
    });
  });
}

test('reduced motion: animations collapse to effectively zero', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(url(PORT.gallery, '/?lang=en'));
  const spinner = page.locator('button[aria-busy="true"] span').first();
  const duration = await spinner.evaluate((el) => getComputedStyle(el).animationDuration);
  expect(parseFloat(duration)).toBeLessThan(0.001);
});

// R2 MED-3: Chromium's close watcher turns a second Escape without user activation in between into a non-cancelable close request, so
// a dialog that only prevents `cancel` closes anyway. The locked (non-dismissible) Dialog must hold against any number of them.
test('locked dialog: repeated Escape never closes it; only the surface ends it', async ({ page }) => {
  await page.goto(url(PORT.gallery, '/?lang=en'));
  await page.getByRole('button', { name: 'Open locked dialog' }).click();
  const dialog = page.getByRole('dialog', { name: 'Payment in progress' });
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(50);
  }
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((el) => el.matches(':modal'))).toBe(true);
  await expect(page.getByRole('button', { name: 'Close' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Finish' }).click();
  await expect(dialog).toBeHidden();
});

test('failing control: a native dialog that only prevents `cancel` does close on a repeated Escape', async ({
  page,
}) => {
  await page.goto(url(PORT.gallery, '/?lang=en'));
  await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.id = 'control-dialog';
    dialog.setAttribute('aria-label', 'control');
    dialog.addEventListener('cancel', (event) => event.preventDefault());
    document.body.append(dialog);
    dialog.showModal();
  });
  const control = page.locator('#control-dialog');
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(50);
  }
  expect(await control.evaluate((el) => (el as HTMLDialogElement).open)).toBe(false);
});

test('consent box: unticked from first paint and after a reload (MED-5)', async ({ page }) => {
  await expectConsentUncheckedOnFirstPaint(page, url(PORT.gallery, '/?lang=en'));
});

test('failing control: the first-paint check catches a pre-ticked consent box', async ({ page }) => {
  await expect(
    expectConsentUncheckedOnFirstPaint(page, url(PORT.gallery, '/?lang=en&control=prechecked')),
  ).rejects.toThrow(/ticked before the person acted/);
});
