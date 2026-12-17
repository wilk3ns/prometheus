import type { UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * The mockup's own pay. text (vault mockup/pay.js COPY @ 48798e0, byte for byte; tests/e2e-web/fitness/mockup-port.test.ts re-reads the
 * vault and compares every key) for the design slots that no owning team has supplied text for yet (founder directive 2026-12-14, text vs
 * design). Regulated slots never come from here: the title, subtitle, consent boxes, guardian labels, VAT notices, CTA, decline title and
 * tips are COPY-U1 (`@prometheus/copy/strings`), the Pulse question, scale and chips are docs/11 §8 (`@prometheus/feedback-whisper`).
 * `discount` is the mockup's `discount(pct)` without its percentage (the server states the discount in cents only; no client maths).
 * The guardian tag and law line exist only in the mockup's static az HTML: ru/en are DERIVED from the mockup's own ru/en guardian text.
 * az/ru await native review (ARCHITECT-T7-PLAN UPSTREAM_FLAGS 5). Lines describing dropped scope (WhatsApp) are flagged to the founder.
 */
export interface MockupPayText {
  readonly pageTitle: string;
  readonly skip: string;
  readonly trustEntity: string;
  readonly officialSource: string;
  readonly subtotal: string;
  readonly paidNowLabel: string;
  readonly paidLaterLabel: string;
  readonly paidLaterVal: string;
  readonly agencyAnchor: string;
  readonly consentTitle: string;
  readonly guardianNamePh: string;
  readonly guardianEmailPh: string;
  readonly cardNumber: string;
  readonly cardExp: string;
  readonly cardCvc: string;
  readonly stripeNote: string;
  readonly helperGuardianName: string;
  readonly helperGuardianEmail: string;
  readonly helperGuardianBox: string;
  readonly conciergeTitle: string;
  readonly conciergeDesc: string;
  readonly declineTag: string;
  readonly declineIntro: string;
  readonly declineRetry: string;
  readonly declineOther: string;
  readonly paidTitle: string;
  readonly studentRow: string;
  readonly amountRow: string;
  readonly pulseL2Title: string;
  readonly pulseSubmit: string;
  readonly pulseSavedClear: string;
  readonly pulseSavedIssue: string;
  readonly discount: string;
  readonly guardianTag: string;
  readonly guardianLaw: string;
}

/** The keys copied from the mockup's COPY (the parity test walks these). */
export const MOCKUP_PAY_KEYS = [
  'pageTitle',
  'skip',
  'trustEntity',
  'officialSource',
  'subtotal',
  'paidNowLabel',
  'paidLaterLabel',
  'paidLaterVal',
  'agencyAnchor',
  'consentTitle',
  'guardianNamePh',
  'guardianEmailPh',
  'cardNumber',
  'cardExp',
  'cardCvc',
  'stripeNote',
  'helperGuardianName',
  'helperGuardianEmail',
  'helperGuardianBox',
  'conciergeTitle',
  'conciergeDesc',
  'declineTag',
  'declineIntro',
  'declineRetry',
  'declineOther',
  'paidTitle',
  'studentRow',
  'amountRow',
  'pulseL2Title',
  'pulseSubmit',
  'pulseSavedClear',
  'pulseSavedIssue',
] as const;

export const MOCKUP_PAY: Readonly<Record<UiLocale, MockupPayText>> = {
  az: {
    pageTitle: 'prometheus. — Valideyn Ödəniş Səhifəsi',
    skip: 'Əsas hissəyə keç',
    trustEntity: 'Estonian OÜ · 0% Komissiya',
    officialSource: 'Rəsmi Mənbə',
    subtotal: 'Xidmət haqqı cəmi',
    paidNowLabel: 'İNDİ ÖDƏNİLƏN (Prometheus Xidmət Haqqı)',
    paidLaterLabel: 'SONRA UNİVERSİTETLƏRƏ BİRBAŞA',
    paidLaterVal: 'İndi €0',
    agencyAnchor:
      'Məlumat üçün: Bakıdakı ənənəvi agentliklər adətən 1,700–3,500 AZN arası komissiya tutur. Prometheus yalnız bir sabit, rəsmi xidmət haqqı tətbiq edir.',
    consentTitle: 'Ödənişdən əvvəl rəsmi təsdiqlər',
    guardianNamePh: 'Məs. Nigar Məmmədova',
    guardianEmailPh: 'valideyn@example.com',
    cardNumber: 'Kart nömrəsi',
    cardExp: 'Bitmə tarixi',
    cardCvc: 'CVC',
    stripeNote: 'Stripe PCI-DSS L1 · 3D Secure 2 · Estoniya OÜ Rəsmi Aİ Fakturası',
    helperGuardianName: '18 yaşdan kiçik tələbə üçün zəhmət olmasa tam adınızı daxil edin.',
    helperGuardianEmail: 'Rəsmi Aİ PDF fakturasının göndərilməsi üçün düzgün e-poçt ünvanı daxil edin.',
    helperGuardianBox: 'Zəhmət olmasa <18 Valideyn / Qəyyum Razılığı xanasını işarələyin.',
    conciergeTitle: 'Ödənişdən əvvəl sualınız var?',
    conciergeDesc: 'Bakı valideyn dəstək komandamız WhatsApp-da cavab verir (09:00–22:00 · adətən 15 dəq).',
    declineTag: 'BANK YOXLANIŞI · PUL ÇIXILMAYIB',
    declineIntro:
      'Azərbaycan kartlarında EUR ilə onlayn ödəniş zamanı bu tez-tez baş verir. Kartınızdan heç bir məbləğ çıxılmayıb:',
    declineRetry: 'Apple / Google Pay ilə yenidən yoxlayın',
    declineOther: 'Başqa kart istifadə edin',
    paidTitle: 'Ödənişiniz uğurla təsdiqləndi',
    studentRow: 'Tələbə',
    amountRow: 'Ödənilən məbləğ',
    pulseL2Title: 'Hansı məqamda sual və ya çətinlik yarandı?',
    pulseSubmit: 'Rəyi göndər',
    pulseSavedClear: '✓ Təşəkkür edirik — rəyiniz qeydə alındı.',
    pulseSavedIssue:
      '✓ Məlumatınız qəbul edildi — istədiyiniz zaman WhatsApp Valideyn Dəstəyinə yaza bilərsiniz.',
    discount: 'Paket endirimi',
    guardianTag: '<18 VALİDEYN RAZILIĞI',
    guardianLaw: 'TsÜS · AR MM Maddə 30 · GDPR Art. 8',
  },
  ru: {
    pageTitle: 'prometheus. — Страница оплаты для родителей',
    skip: 'Перейти к основному содержанию',
    trustEntity: 'Estonian OÜ · 0% Комиссии',
    officialSource: 'Офиц. источник',
    subtotal: 'Сумма сервисных сборов',
    paidNowLabel: 'ОПЛАТА СЕЙЧАС (Сервисный сбор Prometheus)',
    paidLaterLabel: 'ПОЗЖЕ НАПРЯМУЮ ВУЗАМ',
    paidLaterVal: '€0 сейчас',
    agencyAnchor:
      'Для ориентира: традиционные агентства в Баку обычно берут 1,700–3,500 AZN с непрозрачными комиссиями. Prometheus работает по одному фиксированному тарифу.',
    consentTitle: 'Официальные подтверждения перед оплатой',
    guardianNamePh: 'Напр. Nigar Mammadova',
    guardianEmailPh: 'parent@example.com',
    cardNumber: 'Номер карты',
    cardExp: 'Срок действия',
    cardCvc: 'CVC',
    stripeNote: 'Stripe PCI-DSS L1 · 3D Secure 2 · Официальный инвойс ЕС (Estonian OÜ)',
    helperGuardianName: 'Для студента младше 18 лет, пожалуйста, введите Ваше полное имя.',
    helperGuardianEmail: 'Пожалуйста, укажите корректный e-mail для отправки официального инвойса ЕС.',
    helperGuardianBox: 'Пожалуйста, подтвердите пункт согласия родителя / опекуна (<18).',
    conciergeTitle: 'Есть вопрос перед оплатой?',
    conciergeDesc:
      'Наша служба поддержки родителей в Баку отвечает в WhatsApp (09:00–22:00 · обычно за 15 мин).',
    declineTag: 'ПРОВЕРКА БАНКА · СРЕДСТВА НЕ СПИСАНЫ',
    declineIntro:
      'Это обычная ситуация для азербайджанских карт при оплате в EUR. Деньги с Вашей карты не списаны:',
    declineRetry: 'Повторить через Apple / Google Pay',
    declineOther: 'Использовать другую карту',
    paidTitle: 'Ваш платёж успешно подтверждён',
    studentRow: 'Студент',
    amountRow: 'Оплачено',
    pulseL2Title: 'На каком этапе возник вопрос или трудность?',
    pulseSubmit: 'Отправить отзыв',
    pulseSavedClear: '✓ Спасибо — Ваш отзыв сохранён.',
    pulseSavedIssue:
      '✓ Мы записали Ваше обращение — Вы всегда можете написать в поддержку родителей в WhatsApp.',
    discount: 'Пакетная скидка',
    guardianTag: '<18 СОГЛАСИЕ РОДИТЕЛЯ',
    guardianLaw: 'TsÜS · ГК АР Ст. 30 · GDPR Ст. 8',
  },
  en: {
    pageTitle: 'prometheus. — Parent Payment Page',
    skip: 'Skip to main content',
    trustEntity: 'Estonian OÜ · 0% Commission',
    officialSource: 'Official Source',
    subtotal: 'Filing fee subtotal',
    paidNowLabel: 'PAID NOW (Prometheus Service Fee)',
    paidLaterLabel: 'PAID LATER DIRECT TO UNIVERSITIES',
    paidLaterVal: '€0 now',
    agencyAnchor:
      'For reference: traditional Baku agencies typically charge 1,700–3,500 AZN with opaque commissions. Prometheus charges one flat verified service fee.',
    consentTitle: 'Required confirmations before payment',
    guardianNamePh: 'e.g. Nigar Mammadova',
    guardianEmailPh: 'parent@example.com',
    cardNumber: 'Card number',
    cardExp: 'Expiry',
    cardCvc: 'CVC',
    stripeNote: 'Stripe PCI-DSS L1 · 3D Secure 2 · Estonian OÜ Official EU Invoice',
    helperGuardianName: 'For an under-18 applicant, please enter your full legal name.',
    helperGuardianEmail: 'Please enter a valid email address for your official EU PDF invoice.',
    helperGuardianBox: 'Please confirm the <18 Parental / Guardian Authorization checkbox above.',
    conciergeTitle: 'Have a question before paying?',
    conciergeDesc:
      'Our Baku parent support team responds directly on WhatsApp (09:00–22:00 · typically 15 min).',
    declineTag: 'BANK CHECK · CARD NOT CHARGED',
    declineIntro: 'This is common on Azerbaijani bank cards during EUR payments. Your card was not charged:',
    declineRetry: 'Retry with Apple / Google Pay',
    declineOther: 'Use another card',
    paidTitle: 'Payment confirmed successfully',
    studentRow: 'Student',
    amountRow: 'Amount paid',
    pulseL2Title: 'Where did you have a question or issue?',
    pulseSubmit: 'Send feedback',
    pulseSavedClear: '✓ Thank you — your response has been saved.',
    pulseSavedIssue: '✓ Feedback received — you may message our WhatsApp Parent Concierge anytime.',
    discount: 'Smart bundle discount',
    guardianTag: '<18 PARENTAL AUTHORIZATION',
    guardianLaw: 'TsÜS · AZ Civil Code Art. 30 · GDPR Art. 8',
  },
};
