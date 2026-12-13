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
  readonly ttlLabel: string;
  readonly ttlHint: string;
  readonly loading: string;
  readonly missingTitle: string;
  readonly missingBody: string;
  readonly goneTitle: string;
  readonly promoDiscount: string;
  readonly swapCredit: string;
  readonly promoCredit: string;
  readonly vatIncluded: string;
  readonly aznNote: string;
  readonly reassuranceHeading: string;
  readonly reassurance: readonly { readonly title: string; readonly body: string }[];
  readonly helper: string;
  readonly paymentHeading: string;
  readonly confirming: string;
  readonly unavailableTitle: string;
  readonly unavailableBody: string;
  readonly orderChanged: string;
  readonly unavailableBodyRetry: string;
  readonly alreadyPaidTitle: string;
  readonly alreadyPaidBody: string;
  readonly close: string;
  readonly languages: string;
  readonly home: string;
  readonly failedTitle: string;
  readonly failedBody: string;
  readonly refusedTitle: string;
  readonly refusedBody: string;
  readonly unconfirmedTitle: string;
  readonly unconfirmedBody: string;
  readonly processingTitle: string;
  readonly processingBody: string;
  readonly paidBody: string;
  readonly receiptOrder: string;
  readonly legalNav: string;
  readonly terms: string;
  readonly privacy: string;
  readonly refundPolicy: string;
  readonly newTab: string;
}

export const PAY_UI: Readonly<Record<UiLocale, PayText>> = {
  az: {
    ttlLabel: 'Linkin qalan müddəti',
    ttlHint: 'Təhlükəsizlik məqsədilə Stripe ödəniş linki 24 saat aktivdir.',
    loading: 'Sifariş yüklənir',
    missingTitle: 'Link natamamdır',
    missingBody: 'Ödəniş linkini aldığınız mesajdan yenidən açın.',
    goneTitle: 'Link artıq aktiv deyil',
    promoDiscount: 'Promo endirim',
    swapCredit: 'Dəyişdirmə krediti',
    promoCredit: 'Promo kredit',
    vatIncluded: 'O cümlədən ƏDV',
    aznNote:
      'Ödəniş EUR ilə tutulur; bankınızın konvertasiya məzənnəsindən asılı olaraq təqribi AZN məbləği.',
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
    helper: 'Davam etmək üçün yuxarıdakı təsdiq xanasını işarələyin',
    paymentHeading: 'Ödəniş',
    confirming: '3D Secure təsdiqlənir...',
    unavailableTitle: 'Ödəniş forması yüklənmədi',
    unavailableBody:
      'Səhifəni yeniləyin və ya bir az sonra yenidən cəhd edin. Kartınızdan heç nə tutulmayıb.',
    orderChanged: 'Sifariş dəyişib. Zəhmət olmasa yenidən nəzərdən keçirib təsdiqləyin.',
    unavailableBodyRetry: 'Səhifəni yeniləyin və ya bir az sonra yenidən cəhd edin.',
    alreadyPaidTitle: 'Bu sifariş artıq ödənilib',
    alreadyPaidBody: 'Qəbz və təsdiq sənədi ödənişdən sonra e-poçtla göndərilib. Yenidən ödəmək lazım deyil.',
    close: 'Bağlayın',
    languages: 'Dil seçimi',
    home: 'Prometheus ana səhifəsi',
    failedTitle: 'Ödəniş tamamlanmadı',
    failedBody: 'Ödəniş həyata keçmədi. Yenidən cəhd edə bilərsiniz.',
    refusedTitle: 'Kartınız qəbul edilmədi',
    refusedBody: 'Kart məlumatlarını yoxlayın və ya başqa kartla ödəyin.',
    unconfirmedTitle: 'Ödənişin statusunu təsdiqləyə bilmədik',
    unconfirmedBody:
      'Yenidən cəhd etməzdən əvvəl e-poçtunuzda qəbzi və bank tətbiqinizdə ödənişi yoxlayın. Ödəniş keçibsə, qəbz e-poçtla gələcək.',
    processingTitle: 'Ödəniş təsdiqlənir',
    processingBody: 'Bankınız ödənişi hələ təsdiqləyir. Nəticə və qəbz e-poçtla göndəriləcək.',
    paidBody: 'Qəbz və təsdiq sənədi e-poçt ünvanınıza göndərilir.',
    receiptOrder: 'Sifariş',
    legalNav: 'Hüquqi sənədlər',
    terms: 'İstifadə şərtləri',
    privacy: 'Məxfilik siyasəti',
    refundPolicy: 'Geri ödəniş siyasəti',
    newTab: '(yeni vərəqdə açılır)',
  },
  ru: {
    ttlLabel: 'Ссылка действует ещё',
    ttlHint: 'В целях безопасности платёжная ссылка Stripe действует 24 часа.',
    loading: 'Загружаем заказ',
    missingTitle: 'Ссылка неполная',
    missingBody: 'Откройте платёжную ссылку ещё раз из сообщения, в котором Вы её получили.',
    goneTitle: 'Ссылка больше не активна',
    promoDiscount: 'Промо-скидка',
    swapCredit: 'Кредит за замену',
    promoCredit: 'Промо-кредит',
    vatIncluded: 'В том числе НДС',
    aznNote: 'Списание в EUR; сумма в AZN приблизительная и зависит от курса конвертации Вашего банка.',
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
    helper: 'Отметьте подтверждение выше, чтобы продолжить',
    paymentHeading: 'Оплата',
    confirming: 'Подтверждение 3D Secure...',
    unavailableTitle: 'Форма оплаты не загрузилась',
    unavailableBody: 'Обновите страницу или попробуйте чуть позже. С Вашей карты ничего не списано.',
    orderChanged: 'Заказ изменился. Пожалуйста, проверьте его и подтвердите ещё раз.',
    unavailableBodyRetry: 'Обновите страницу или попробуйте чуть позже.',
    alreadyPaidTitle: 'Этот заказ уже оплачен',
    alreadyPaidBody:
      'Квитанция и подтверждение были отправлены на e-mail после оплаты. Платить ещё раз не нужно.',
    close: 'Закрыть',
    languages: 'Выбор языка',
    home: 'Главная страница Prometheus',
    failedTitle: 'Оплата не завершена',
    failedBody: 'Платёж не прошёл. Можно попробовать ещё раз.',
    refusedTitle: 'Карта не принята',
    refusedBody: 'Проверьте данные карты или оплатите другой картой.',
    unconfirmedTitle: 'Не удалось подтвердить статус платежа',
    unconfirmedBody:
      'Прежде чем пробовать снова, проверьте e-mail на наличие квитанции и приложение банка на наличие списания. Если платёж прошёл, квитанция придёт на e-mail.',
    processingTitle: 'Платёж подтверждается',
    processingBody: 'Ваш банк ещё подтверждает платёж. Результат и квитанция придут на e-mail.',
    paidBody: 'Квитанция и подтверждение отправляются на Ваш e-mail.',
    receiptOrder: 'Заказ',
    legalNav: 'Правовые документы',
    terms: 'Условия использования',
    privacy: 'Политика конфиденциальности',
    refundPolicy: 'Политика возврата',
    newTab: '(откроется в новой вкладке)',
  },
  en: {
    ttlLabel: 'Link valid for',
    ttlHint: 'For your security, this Stripe payment link is active for 24 hours.',
    loading: 'Loading the order',
    missingTitle: 'This link is incomplete',
    missingBody: 'Open the payment link again from the message you received it in.',
    goneTitle: 'This link is no longer active',
    promoDiscount: 'Promo discount',
    swapCredit: 'Swap credit',
    promoCredit: 'Promo credit',
    vatIncluded: 'Including VAT',
    aznNote: 'Charged in EUR; the AZN amount is approximate and depends on your bank’s conversion rate.',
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
    helper: 'Tick the confirmation above to continue',
    paymentHeading: 'Payment',
    confirming: 'Confirming 3D Secure...',
    unavailableTitle: 'The payment form did not load',
    unavailableBody: 'Refresh the page or try again a little later. Nothing has been charged to your card.',
    orderChanged: 'The order has changed. Please review it and confirm again.',
    unavailableBodyRetry: 'Refresh the page or try again a little later.',
    alreadyPaidTitle: 'This order has already been paid',
    alreadyPaidBody:
      'The receipt and the confirmation were emailed after the payment. There is nothing more to pay.',
    close: 'Close',
    languages: 'Language switcher',
    home: 'Prometheus home',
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
    paidBody: 'The receipt and the confirmation are on their way to your email.',
    receiptOrder: 'Order',
    legalNav: 'Legal documents',
    terms: 'Terms of service',
    privacy: 'Privacy policy',
    refundPolicy: 'Refund policy',
    newTab: '(opens in a new tab)',
  },
};
