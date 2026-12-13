// Verbatim marketing lines from vault `marketing/04-multilingual-copy-and-creative-bank.md` (pin 48798e0; ENG-T7 §2, ADR-S-T7-17) that the
// site still renders: the tagline (legal-page footer) and the §1.1 nav labels (the legal-page header, and the landing's nav slots through
// mockup/content.ts). Re-verified byte-for-byte against the vault by test/content.test.ts whenever PROMETHEUS_VAULT_DIR is set. The landing
// itself is the founder's mockup (T7 M-A1R); marketing/04's other landing lines are not rendered (see mockup/content.ts for why).
import type { UiLocale } from '@prometheus/ui-tokens/primitives';

type ByLocale<T> = Readonly<Record<UiLocale, T>>;

/** marketing/04 §0.1 (the official taglines, also in brand/tokens.json). */
export const TAGLINE: ByLocale<string> = {
  az: 'Bilik İşığı. Dünya Universitetlərinə Açıq Yolun.',
  ru: 'Свет Знаний. Твой Прямой Путь в Мировые Университеты.',
  en: 'The Light of Knowledge. Your Path to Global Universities.',
};

/** marketing/04 §1.1 (nav links and the secondary nav CTA; only the links whose sections ship). */
export const NAV: ByLocale<{ readonly pricing: string; readonly faq: string; readonly signIn: string }> = {
  az: { pricing: 'Qiymətlər', faq: 'Suallar', signIn: 'Daxil ol' },
  ru: { pricing: 'Тарифы', faq: 'Частые вопросы', signIn: 'Войти' },
  en: { pricing: 'Pricing', faq: 'FAQ', signIn: 'Sign In' },
};
