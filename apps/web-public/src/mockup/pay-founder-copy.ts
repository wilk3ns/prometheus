import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { MOCKUP_PAY, type MockupPayText } from './pay-copy';

/**
 * Founder decision 2026-12-15 "Telegram only (no WhatsApp anywhere)": the pay. slots that named the mockup's WhatsApp Parent Concierge
 * now point parents to the support email (no parent Telegram contact exists yet; none is invented). The design is untouched: same slots,
 * comparable length. mockup/pay-copy.ts stays the mockup's text byte for byte (its vault parity test still holds); `PAY_TEXT` lays these
 * lines over it, and every pay. component reads `PAY_TEXT`. Studio drafts in en/az/ru, FLAGGED for marketing and native review.
 * test/content.test.ts pins that no rendered pay. or landing string names WhatsApp in any locale.
 */
export const PAY_FOUNDER_LINES: Readonly<Record<UiLocale, Partial<MockupPayText>>> = {
  en: {
    conciergeDesc: 'Our parent support team answers every question by email — write to us before you pay.',
    pulseSavedIssue: '✓ Feedback received — you can email our parent support team anytime.',
  },
  az: {
    conciergeDesc: 'Valideyn dəstək komandamız hər suala e-poçtla cavab verir — ödənişdən əvvəl bizə yazın.',
    pulseSavedIssue:
      '✓ Məlumatınız qəbul edildi — istədiyiniz zaman Valideyn Dəstəyinə e-poçtla yaza bilərsiniz.',
  },
  ru: {
    conciergeDesc: 'Служба поддержки родителей отвечает на любой вопрос по e-mail — напишите нам до оплаты.',
    pulseSavedIssue:
      '✓ Мы записали Ваше обращение — Вы всегда можете написать в поддержку родителей по e-mail.',
  },
};

/** The text every pay. component renders: the mockup's, with the founder's lines laid over it. */
export const PAY_TEXT: Readonly<Record<UiLocale, MockupPayText>> = {
  az: { ...MOCKUP_PAY.az, ...PAY_FOUNDER_LINES.az },
  ru: { ...MOCKUP_PAY.ru, ...PAY_FOUNDER_LINES.ru },
  en: { ...MOCKUP_PAY.en, ...PAY_FOUNDER_LINES.en },
};
