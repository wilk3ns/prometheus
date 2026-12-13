import type { UiLocale } from '@prometheus/ui-tokens/primitives';

/**
 * Studio-authored UI microcopy of the parent payment page (ADR-S-T7-17): headings, ledger labels, state lines. Respectful `Siz` / `Вы`
 * (ux/01 §1.3). None of it is regulated text: the title, subtitle, CTA, consent boxes, guardian labels, VAT notices, expiry and decline
 * texts are COPY-U1, verbatim through `@prometheus/copy/strings`. Where ux/01 §2.2 gives the exact words (the TTL tooltip and the
 * "3D Secure" loading line in az, the unticked-box helper in az and ru, the AZN footnote in az) they are used as written. az/ru await
 * native review before T8 (ARCHITECT-T7-PLAN UPSTREAM_FLAGS 5).
 *
 * RELEASE-PENDING (R3a MED-5): the reassurance rows are studio text on a pre-contract surface. They make no refund promise of their own
 * (ux/01 Block 4 item 3, "100% refund on Scenario A or D", conflicts with the FO-T6-1 A/B/C ruling of COMM-ARCH-T7-RULINGS §2 and is routed
 * to legal); the section carries `data-legal-pending="reassurance"` until legal issues COPY-U1 keys for it. The payment-outcome lines
 * (`failed*`, `refused*`, `unconfirmed*`, R3a MED-2) are studio microcopy awaiting the same review; none of them claims that nothing was
 * charged unless the page knows it (the form never loaded).
 */
export interface PayText {
  readonly pageTitle: string;
  readonly skip: string;
  readonly entity: string;
  readonly ttlLabel: string;
  readonly ttlHint: string;
  readonly loading: string;
  readonly missingTitle: string;
  readonly missingBody: string;
  readonly goneTitle: string;
  readonly linesHeading: string;
  readonly tier: string;
  readonly subtotal: string;
  readonly bundleDiscount: string;
  readonly promoDiscount: string;
  readonly swapCredit: string;
  readonly promoCredit: string;
  readonly paidNow: string;
  readonly vatIncluded: string;
  readonly aznNote: string;
  readonly paidLater: string;
  readonly paidLaterValue: string;
  readonly reassuranceHeading: string;
  readonly reassurance: readonly { readonly title: string; readonly body: string }[];
  readonly consentHeading: string;
  readonly guardianHeading: string;
  readonly guardianNameError: string;
  readonly guardianEmailError: string;
  readonly helper: string;
  readonly paymentHeading: string;
  readonly cardNote: string;
  readonly confirming: string;
  readonly unavailableTitle: string;
  readonly unavailableBody: string;
  readonly orderChanged: string;
  readonly declineAnotherCard: string;
  readonly failedTitle: string;
  readonly failedBody: string;
  readonly refusedTitle: string;
  readonly refusedBody: string;
  readonly unconfirmedTitle: string;
  readonly unconfirmedBody: string;
  readonly processingTitle: string;
  readonly processingBody: string;
  readonly paidTitle: string;
  readonly paidBody: string;
  readonly receiptOrder: string;
  readonly receiptStudent: string;
  readonly receiptAmount: string;
  readonly legalNav: string;
  readonly terms: string;
  readonly privacy: string;
  readonly refundPolicy: string;
  readonly newTab: string;
}

export const PAY_UI: Readonly<Record<UiLocale, PayText>> = {
  az: {
    pageTitle: 'Valideyn ödəniş səhifəsi · Prometheus',
    skip: 'Əsas hissəyə keçin',
    entity: 'Prometheus OÜ (Estoniya) · 0% agentlik komissiyası',
    ttlLabel: 'Linkin qalan müddəti',
    ttlHint: 'Təhlükəsizlik məqsədilə Stripe ödəniş linki 24 saat aktivdir.',
    loading: 'Sifariş yüklənir',
    missingTitle: 'Link natamamdır',
    missingBody: 'Ödəniş linkini aldığınız mesajdan yenidən açın.',
    goneTitle: 'Link artıq aktiv deyil',
    linesHeading: 'Seçilmiş proqramlar',
    tier: 'Tarif',
    subtotal: 'Xidmət haqqı cəmi',
    bundleDiscount: 'Paket endirimi',
    promoDiscount: 'Promo endirim',
    swapCredit: 'Dəyişdirmə krediti',
    promoCredit: 'Promo kredit',
    paidNow: 'İndi ödənilir (Prometheus xidmət haqqı)',
    vatIncluded: 'O cümlədən ƏDV',
    aznNote:
      'Ödəniş EUR ilə tutulur; bankınızın konvertasiya məzənnəsindən asılı olaraq təqribi AZN məbləği.',
    paidLater: 'Universitetlərin rəsmi portal rüsumları',
    paidLaterValue: 'İndi €0 — sonra birbaşa rəsmi portalda',
    reassuranceHeading: 'Prometheus və bu ödəniş haqqında',
    reassurance: [
      {
        title: 'Estoniya OÜ · Rəsmi Aİ fakturası',
        body: 'Prometheus Estoniyada qeydiyyatdan keçmiş OÜ-dur. Ödənişdən sonra rəsmi PDF faktura e-poçtla göndərilir.',
      },
      {
        title: 'Stripe PCI-DSS Level 1 · 3D Secure 2',
        body: 'Kart məlumatları Prometheus-da saxlanılmır: ödənişi Stripe və bankınızın 3D Secure təsdiqi aparır.',
      },
      {
        title: 'Geri ödəniş və dəyişdirmə',
        body: 'Nəyin və hansı hallarda geri ödənilə və ya dəyişdirilə biləcəyi Geri ödəniş siyasətində göstərilir.',
      },
      {
        title: 'Portallara nəzarət tələbədədir',
        body: 'Universitet portalları tələbənin öz adına açılır; Prometheus universitetlərdən komissiya almır.',
      },
    ],
    consentHeading: 'Ödənişdən əvvəl təsdiqlər',
    guardianHeading: 'Valideyn / qəyyum razılığı (18 yaşdan kiçik müraciətçi)',
    guardianNameError: 'Tam adınızı daxil edin.',
    guardianEmailError: 'Düzgün e-poçt ünvanı daxil edin.',
    helper: 'Davam etmək üçün yuxarıdakı təsdiq xanasını işarələyin',
    paymentHeading: 'Ödəniş',
    cardNote: 'Stripe PCI-DSS Level 1 · 3D Secure 2',
    confirming: '3D Secure təsdiqlənir...',
    unavailableTitle: 'Ödəniş forması yüklənmədi',
    unavailableBody:
      'Səhifəni yeniləyin və ya bir az sonra yenidən cəhd edin. Kartınızdan heç nə tutulmayıb.',
    orderChanged: 'Sifariş dəyişib. Zəhmət olmasa yenidən nəzərdən keçirib təsdiqləyin.',
    declineAnotherCard: 'Başqa kartla ödəyin',
    failedTitle: 'Ödəniş tamamlanmadı',
    failedBody: 'Ödəniş həyata keçmədi. Yenidən cəhd edə bilərsiniz.',
    refusedTitle: 'Kartınız qəbul edilmədi',
    refusedBody: 'Kart məlumatlarını yoxlayın və ya başqa kartla ödəyin.',
    unconfirmedTitle: 'Ödənişin statusunu təsdiqləyə bilmədik',
    unconfirmedBody:
      'Yenidən cəhd etməzdən əvvəl e-poçtunuzda qəbzi və bank tətbiqinizdə ödənişi yoxlayın. Ödəniş keçibsə, qəbz e-poçtla gələcək.',
    processingTitle: 'Ödəniş təsdiqlənir',
    processingBody: 'Bankınız ödənişi hələ təsdiqləyir. Nəticə və qəbz e-poçtla göndəriləcək.',
    paidTitle: 'Ödənişiniz qəbul edildi',
    paidBody: 'Qəbz və təsdiq sənədi e-poçt ünvanınıza göndərilir.',
    receiptOrder: 'Sifariş',
    receiptStudent: 'Tələbə',
    receiptAmount: 'Ödənilən məbləğ',
    legalNav: 'Hüquqi sənədlər',
    terms: 'İstifadə şərtləri',
    privacy: 'Məxfilik siyasəti',
    refundPolicy: 'Geri ödəniş siyasəti',
    newTab: '(yeni vərəqdə açılır)',
  },
  ru: {
    pageTitle: 'Страница оплаты для родителей · Prometheus',
    skip: 'Перейти к основному содержанию',
    entity: 'Prometheus OÜ (Эстония) · 0% агентской комиссии',
    ttlLabel: 'Ссылка действует ещё',
    ttlHint: 'В целях безопасности платёжная ссылка Stripe действует 24 часа.',
    loading: 'Загружаем заказ',
    missingTitle: 'Ссылка неполная',
    missingBody: 'Откройте платёжную ссылку ещё раз из сообщения, в котором Вы её получили.',
    goneTitle: 'Ссылка больше не активна',
    linesHeading: 'Выбранные программы',
    tier: 'Тариф',
    subtotal: 'Сумма сервисных сборов',
    bundleDiscount: 'Пакетная скидка',
    promoDiscount: 'Промо-скидка',
    swapCredit: 'Кредит за замену',
    promoCredit: 'Промо-кредит',
    paidNow: 'Оплата сейчас (сервисный сбор Prometheus)',
    vatIncluded: 'В том числе НДС',
    aznNote: 'Списание в EUR; сумма в AZN приблизительная и зависит от курса конвертации Вашего банка.',
    paidLater: 'Официальные сборы порталов вузов',
    paidLaterValue: '€0 сейчас — позже напрямую на официальном портале',
    reassuranceHeading: 'О Prometheus и этом платеже',
    reassurance: [
      {
        title: 'Эстонское OÜ · официальный инвойс ЕС',
        body: 'Prometheus — компания OÜ, зарегистрированная в Эстонии. После оплаты официальный PDF-инвойс приходит на e-mail.',
      },
      {
        title: 'Stripe PCI-DSS Level 1 · 3D Secure 2',
        body: 'Данные карты не хранятся у Prometheus: платёж проводит Stripe с подтверждением 3D Secure Вашего банка.',
      },
      {
        title: 'Возвраты и замены',
        body: 'Что и в каких случаях можно вернуть или заменить, указано в Политике возврата.',
      },
      {
        title: 'Порталы под контролем студента',
        body: 'Порталы вузов открываются на имя студента; Prometheus не получает комиссий от университетов.',
      },
    ],
    consentHeading: 'Подтверждения перед оплатой',
    guardianHeading: 'Согласие родителя / опекуна (абитуриенту нет 18 лет)',
    guardianNameError: 'Укажите Ваше полное имя.',
    guardianEmailError: 'Укажите корректный e-mail.',
    helper: 'Отметьте подтверждение выше, чтобы продолжить',
    paymentHeading: 'Оплата',
    cardNote: 'Stripe PCI-DSS Level 1 · 3D Secure 2',
    confirming: 'Подтверждение 3D Secure...',
    unavailableTitle: 'Форма оплаты не загрузилась',
    unavailableBody: 'Обновите страницу или попробуйте чуть позже. С Вашей карты ничего не списано.',
    orderChanged: 'Заказ изменился. Пожалуйста, проверьте его и подтвердите ещё раз.',
    declineAnotherCard: 'Оплатить другой картой',
    failedTitle: 'Оплата не завершена',
    failedBody: 'Платёж не прошёл. Можно попробовать ещё раз.',
    refusedTitle: 'Карта не принята',
    refusedBody: 'Проверьте данные карты или оплатите другой картой.',
    unconfirmedTitle: 'Не удалось подтвердить статус платежа',
    unconfirmedBody:
      'Прежде чем пробовать снова, проверьте e-mail на наличие квитанции и приложение банка на наличие списания. Если платёж прошёл, квитанция придёт на e-mail.',
    processingTitle: 'Платёж подтверждается',
    processingBody: 'Ваш банк ещё подтверждает платёж. Результат и квитанция придут на e-mail.',
    paidTitle: 'Ваш платёж принят',
    paidBody: 'Квитанция и подтверждение отправляются на Ваш e-mail.',
    receiptOrder: 'Заказ',
    receiptStudent: 'Студент',
    receiptAmount: 'Оплачено',
    legalNav: 'Правовые документы',
    terms: 'Условия использования',
    privacy: 'Политика конфиденциальности',
    refundPolicy: 'Политика возврата',
    newTab: '(откроется в новой вкладке)',
  },
  en: {
    pageTitle: 'Parent payment page · Prometheus',
    skip: 'Skip to main content',
    entity: 'Prometheus OÜ (Estonia) · 0% agency commission',
    ttlLabel: 'Link valid for',
    ttlHint: 'For your security, this Stripe payment link is active for 24 hours.',
    loading: 'Loading the order',
    missingTitle: 'This link is incomplete',
    missingBody: 'Open the payment link again from the message you received it in.',
    goneTitle: 'This link is no longer active',
    linesHeading: 'Selected programmes',
    tier: 'Tier',
    subtotal: 'Service fee subtotal',
    bundleDiscount: 'Bundle discount',
    promoDiscount: 'Promo discount',
    swapCredit: 'Swap credit',
    promoCredit: 'Promo credit',
    paidNow: 'Paid now (Prometheus service fee)',
    vatIncluded: 'Including VAT',
    aznNote: 'Charged in EUR; the AZN amount is approximate and depends on your bank’s conversion rate.',
    paidLater: 'Official university portal fees',
    paidLaterValue: '€0 now — paid later directly on the official portal',
    reassuranceHeading: 'About Prometheus and this payment',
    reassurance: [
      {
        title: 'Estonian OÜ · official EU invoice',
        body: 'Prometheus is an OÜ registered in Estonia. After payment, the official PDF invoice is sent by email.',
      },
      {
        title: 'Stripe PCI-DSS Level 1 · 3D Secure 2',
        body: 'Prometheus never stores card details: Stripe processes the payment with your bank’s 3D Secure confirmation.',
      },
      {
        title: 'Refunds and swaps',
        body: 'What can be refunded or swapped, and when, is set out in the Refund policy.',
      },
      {
        title: 'The student controls every portal',
        body: 'University portals are opened in the student’s own name; Prometheus takes no commission from universities.',
      },
    ],
    consentHeading: 'Confirmations before payment',
    guardianHeading: 'Parent / guardian consent (applicant under 18)',
    guardianNameError: 'Enter your full name.',
    guardianEmailError: 'Enter a valid email address.',
    helper: 'Tick the confirmation above to continue',
    paymentHeading: 'Payment',
    cardNote: 'Stripe PCI-DSS Level 1 · 3D Secure 2',
    confirming: 'Confirming 3D Secure...',
    unavailableTitle: 'The payment form did not load',
    unavailableBody: 'Refresh the page or try again a little later. Nothing has been charged to your card.',
    orderChanged: 'The order has changed. Please review it and confirm again.',
    declineAnotherCard: 'Pay with another card',
    failedTitle: 'The payment was not completed',
    failedBody: 'The payment did not go through. You can try again.',
    refusedTitle: 'Your card was not accepted',
    refusedBody: 'Check the card details, or pay with another card.',
    unconfirmedTitle: 'We couldn’t confirm the payment status',
    unconfirmedBody:
      'Before you try again, check your email for a receipt and your bank app for a charge. If the payment went through, the receipt will arrive by email.',
    processingTitle: 'Your payment is being confirmed',
    processingBody:
      'Your bank is still confirming the payment. The result and the receipt will follow by email.',
    paidTitle: 'Your payment has been received',
    paidBody: 'The receipt and the confirmation are on their way to your email.',
    receiptOrder: 'Order',
    receiptStudent: 'Student',
    receiptAmount: 'Amount paid',
    legalNav: 'Legal documents',
    terms: 'Terms of service',
    privacy: 'Privacy policy',
    refundPolicy: 'Refund policy',
    newTab: '(opens in a new tab)',
  },
};
