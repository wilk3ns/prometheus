import type { UiLocale } from '@prometheus/ui-tokens/primitives';

/**
 * Studio-authored UI microcopy of web-public (ADR-S-T7-17): navigation labels, page titles and the status lines of the unsubscribe and
 * mute views. None of it is regulated text: legal, consent and transactional outcome strings come verbatim from `@prometheus/copy`,
 * marketing lines verbatim from `./marketing.ts`, the landing's text from the founder's mockup (`../mockup/content.ts`), legal notices verbatim from `./legal.ts`. az/ru await native review before T8
 * (ARCHITECT-T7-PLAN UPSTREAM_FLAGS 5). The type forces the same keys in every locale; test/content.test.ts proves none is empty.
 */
export interface UiText {
  readonly skipToContent: string;
  readonly mainNav: string;
  readonly legalNav: string;
  readonly contact: string;
  readonly pages: {
    readonly terms: string;
    readonly privacy: string;
    readonly refundPolicy: string;
    readonly imprint: string;
  };
  readonly unsubscribe: {
    readonly title: string;
    readonly action: string;
    readonly invalid: string;
    readonly incomplete: string;
  };
  readonly mute: {
    readonly title: string;
    readonly done: string;
    readonly invalid: string;
    readonly incomplete: string;
  };
  /** Accessible names of the landing's controls and landmarks (the mockup wrote them in English only). */
  readonly landing: {
    readonly home: string;
    readonly language: string;
    readonly openMenu: string;
    readonly closeMenu: string;
    readonly menu: string;
    readonly mobileNav: string;
    readonly universities: string;
    readonly readiness: string;
    readonly exampleUniversities: string;
    readonly heroPhoto: string;
    readonly campusPhoto: string;
  };
}

export const UI: Readonly<Record<UiLocale, UiText>> = {
  az: {
    skipToContent: 'Əsas məzmuna keç',
    mainNav: 'Əsas naviqasiya',
    legalNav: 'Hüquqi sənədlər',
    contact: 'Əlaqə',
    pages: {
      terms: 'İstifadə şərtləri',
      privacy: 'Məxfilik siyasəti',
      refundPolicy: 'Geri ödəniş siyasəti',
      imprint: 'Hüquqi məlumat',
    },
    unsubscribe: {
      title: 'E-poçt seçimləri',
      action: 'Reklam e-poçtlarından imtina et',
      invalid: 'Bu imtina linki etibarsızdır və ya artıq işləmir.',
      incomplete: 'Link natamamdır. Onu e-poçtunuzdan yenidən açın.',
    },
    mute: {
      title: 'Universitet portalı xatırlatmaları',
      done: 'Bu universitet üçün xatırlatmalar söndürüldü.',
      invalid: 'Bu link etibarsızdır və ya vaxtı bitib.',
      incomplete: 'Link natamamdır. Onu e-poçtunuzdan yenidən açın.',
    },
    landing: {
      home: 'Prometheus ana səhifə',
      language: 'Dil seçimi',
      openMenu: 'Menyunu aç',
      closeMenu: 'Menyunu bağla',
      menu: 'Naviqasiya menyusu',
      mobileNav: 'Mobil naviqasiya',
      universities: 'Hədəf dövlət universitetləri',
      readiness: 'Müraciətə hazırlıq',
      exampleUniversities: 'Nümunə universitetlər',
      heroPhoto: 'Avropada oxumağa hazır, axşam günəşində gülümsəyən tələbə',
      campusPhoto: 'Günəşli Avropa universitet həyətində gülümsəyən tələbə',
    },
  },
  ru: {
    skipToContent: 'Перейти к содержанию',
    mainNav: 'Основная навигация',
    legalNav: 'Правовые документы',
    contact: 'Контакты',
    pages: {
      terms: 'Условия использования',
      privacy: 'Политика конфиденциальности',
      refundPolicy: 'Политика возврата',
      imprint: 'Выходные данные',
    },
    unsubscribe: {
      title: 'Настройки рассылки',
      action: 'Отписаться от рекламных писем',
      invalid: 'Эта ссылка для отписки недействительна или больше не работает.',
      incomplete: 'Ссылка неполная. Откройте её снова из письма.',
    },
    mute: {
      title: 'Напоминания о портале университета',
      done: 'Напоминания для этого университета отключены.',
      invalid: 'Ссылка недействительна или срок её действия истёк.',
      incomplete: 'Ссылка неполная. Откройте её снова из письма.',
    },
    landing: {
      home: 'Prometheus — главная',
      language: 'Выбор языка',
      openMenu: 'Открыть меню',
      closeMenu: 'Закрыть меню',
      menu: 'Меню навигации',
      mobileNav: 'Мобильная навигация',
      universities: 'Целевые государственные университеты',
      readiness: 'Готовность к подаче',
      exampleUniversities: 'Примеры университетов',
      heroPhoto: 'Улыбающаяся студентка в тёплом закатном свете, готовая учиться в Европе',
      campusPhoto: 'Улыбающаяся студентка в солнечном дворе европейского университета',
    },
  },
  en: {
    skipToContent: 'Skip to content',
    mainNav: 'Main navigation',
    legalNav: 'Legal',
    contact: 'Contact',
    pages: {
      terms: 'Terms of Service',
      privacy: 'Privacy Policy',
      refundPolicy: 'Refund Policy',
      imprint: 'Imprint',
    },
    unsubscribe: {
      title: 'Email preferences',
      action: 'Unsubscribe from promotional emails',
      invalid: 'This unsubscribe link is invalid or no longer works.',
      incomplete: 'This link is incomplete. Open it again from your email.',
    },
    mute: {
      title: 'University portal reminders',
      done: 'Reminders for this university are now off.',
      invalid: 'This link is invalid or has expired.',
      incomplete: 'This link is incomplete. Open it again from your email.',
    },
    landing: {
      home: 'Prometheus home',
      language: 'Language switcher',
      openMenu: 'Open menu',
      closeMenu: 'Close menu',
      menu: 'Navigation menu',
      mobileNav: 'Mobile navigation',
      universities: 'Target global public universities',
      readiness: 'Application readiness',
      exampleUniversities: 'Example universities',
      heroPhoto: 'Smiling student in warm golden-hour sunlight ready to study in Europe',
      campusPhoto: 'Smiling student in a sunlit European university courtyard',
    },
  },
};
