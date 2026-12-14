import type { UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * Checkout, decline and story text that is not a string of the mockup's `COPY` dictionary (those are in mockup/dashboard-copy.ts, byte-
 * checked against the vault). Three kinds, each marked:
 *  - MOCKUP: the mockup's own words that it draws as static HTML (dashboard.html, English only there) or through functions
 *    (`checkout.bundleDiscount`, `checkout.payBtn`: az/ru from the mockup's own dictionary); az/ru of the static HTML are studio
 *    translations awaiting native review.
 *  - TELEGRAM-ONLY (founder decision 2026-12-15): studio text in the slots whose mockup text named WhatsApp (`checkout.payerParentDesc`,
 *    `checkout.refCopy`, `refer.shareWhatsapp`, `checkout.shareWhatsapp`); flagged for marketing.
 *  - STUDIO: states the mockup does not draw (loading, refusal, processing, notices, the pending parent link, the story's real-data
 *    lines). Never regulated text: consents, guardian labels, VAT notices and the decline title/tips are COPY-U1 (`regulated()`).
 * Every TELEGRAM-ONLY and STUDIO line renders with `data-copy-pending` (release-pending marker, web-surfaces fitness). Informal sən / ты,
 * as the portal mockup. No figure is written here: amounts arrive from the server and are only formatted.
 */
export interface CheckoutCopy {
  // MOCKUP (static HTML / functions)
  readonly bundleDiscount: (pct: number) => string;
  readonly payBtn: (eur: string, azn: number) => string;
  readonly removeItem: (name: string) => string;
  readonly payerGroup: string;
  readonly guardianTag: string;
  readonly guardianLaw: string;
  readonly referTag: string;
  readonly storyTag: string;
  readonly storyKicker: string;
  readonly storyHeadline: (n: number) => string;
  readonly storyFootClaim: string;
  readonly declineTag: string;
  readonly close: string;
  // TELEGRAM-ONLY
  readonly payerParentDesc: string;
  readonly shareLink: string;
  readonly refCopy: string;
  readonly referShareTelegram: string;
  // STUDIO
  readonly foundingBeta: string;
  readonly promoDiscount: string;
  readonly swapCredit: string;
  readonly promoCredit: string;
  readonly aznNote: string;
  readonly loading: string;
  readonly failed: string;
  readonly retry: string;
  readonly refusedTitle: string;
  readonly priceChanged: string;
  readonly confirming: string;
  readonly settlingTitle: string;
  readonly settlingBody: string;
  readonly payFailedTitle: string;
  readonly payFailedBody: string;
  readonly cardRefusedTitle: string;
  readonly cardRefusedBody: string;
  readonly unconfirmedTitle: string;
  readonly unconfirmedBody: string;
  readonly unavailableTitle: string;
  readonly unavailableBody: string;
  readonly unavailableBodyRetry: string;
  readonly support: string;
  readonly linkMinting: string;
  readonly linkFailed: string;
  readonly linkWaiting: string;
  readonly linkReplace: string;
  readonly linkReplaced: string;
  readonly linkExpired: string;
  readonly linkCreate: string;
  readonly linkCreateNote: string;
  readonly linkClosed: string;
  readonly alreadyPurchased: string;
  readonly inOpenOrder: string;
  readonly attemptsExhausted: string;
  readonly purchasedTag: string;
  readonly openOrderTag: string;
  readonly resumeTitle: string;
  readonly resumeBody: string;
  readonly linkBlockedBySelf: string;
  readonly payClosesLink: string;
  readonly payClosesLinkAck: string;
  readonly linkHidden: string;
  readonly quoteExpired: string;
  readonly unconfirmedRetry: string;
  readonly ttlLabel: string;
  readonly paidByParent: string;
  readonly referCopied: string;
  /** the headline when no match is eligible yet (a card never says "0 eligible") */
  readonly storyMatched: (n: number) => string;
  readonly storyScholarships: (n: number) => string;
  readonly storyZeroTuition: (n: number) => string;
  readonly storyCountries: (n: number) => string;
  readonly storyCaption: (season: string, host: string) => string;
  readonly storyShare: string;
  readonly storyFailed: string;
  readonly storyAlt: string;
}

const plural = (locale: UiLocale, n: number, forms: Partial<Record<Intl.LDMLPluralRule, string>>): string =>
  (forms[new Intl.PluralRules(locale).select(n)] ?? forms.other ?? '').replace('{n}', String(n));

export const CHECKOUT_COPY: Readonly<Record<UiLocale, CheckoutCopy>> = {
  en: {
    bundleDiscount: (pct) => `Smart bundle discount (-${String(pct)}%)`,
    payBtn: (eur, azn) => `Pay ${eur} Securely (≈ ${String(azn)} AZN) →`,
    removeItem: (name) => `Remove ${name}`,
    payerGroup: 'Payer selection',
    guardianTag: '<18 GUARDIAN AUTHORIZATION',
    guardianLaw: 'TsÜS · AZ Civil Code Art. 30 · GDPR Art. 8',
    referTag: 'REFER & EARN · €20 / €25 CREDIT',
    storyTag: 'ZERO-PII SHARE CARD · 1080×1920',
    storyKicker: 'VERIFIED PUBLIC EU ELIGIBILITY',
    storyHeadline: (n) => `${String(n)} European Universities Eligible Now ✓`,
    storyFootClaim: 'Zero Personal Data · 0% Commission',
    declineTag: 'SOFT BANK DECLINE · CARD NOT CHARGED',
    close: 'Close',
    payerParentDesc: 'Clean 24h link to copy or share on Telegram · Zero login',
    shareLink: 'Share link…',
    refCopy:
      'Share your personal invite code on Telegram. Your credit unlocks automatically after your friend completes their first paid application.',
    referShareTelegram: 'Share on Telegram',
    foundingBeta: 'Founding Beta discount',
    promoDiscount: 'Promo discount',
    swapCredit: 'Swap credit',
    promoCredit: 'Promo credit',
    aznNote: '* Charged in EUR; the AZN amount is approximate and depends on your bank’s conversion rate.',
    loading: 'Pricing your shortlist…',
    failed: 'Your checkout could not be loaded.',
    retry: 'Try again',
    refusedTitle: 'This shortlist cannot be checked out yet',
    priceChanged: 'The price of your shortlist has changed. Please review it and confirm again.',
    confirming: 'Confirming 3D Secure…',
    settlingTitle: 'Your payment is being confirmed',
    settlingBody:
      'Your bank is still confirming the payment. This page updates by itself; the receipt follows by email.',
    payFailedTitle: 'The payment was not completed',
    payFailedBody: 'The payment did not go through. You can try again.',
    cardRefusedTitle: 'Your card was not accepted',
    cardRefusedBody: 'Check the card details, or pay with another card.',
    unconfirmedTitle: 'We couldn’t confirm the payment status',
    unconfirmedBody:
      'Before you try again, check your email for a receipt and your bank app for a charge. If the payment went through, this page and your email will show it.',
    unavailableTitle: 'The payment form did not load',
    unavailableBody: 'Refresh the page or try again a little later. Nothing has been charged to your card.',
    unavailableBodyRetry: 'Refresh the page or try again a little later.',
    support: 'Email support',
    linkMinting: 'Creating your secure payment link…',
    linkFailed: 'The payment link could not be created.',
    linkWaiting: 'Waiting for your parent’s payment. This page updates as soon as it arrives.',
    linkReplace: 'Make a new link (the old one stops working)',
    linkReplaced: 'New link ready ✓ — the old one no longer works',
    linkExpired: 'This payment link has expired. Make a new one to send to your parent.',
    linkCreate: 'Create payment link',
    alreadyPurchased:
      'You have already paid for one of these programs. It is in your Applications; remove it from the shortlist to continue.',
    inOpenOrder: 'One of these programs is in another open payment. Finish or replace that payment first.',
    attemptsExhausted:
      'Too many card attempts in the last 24 hours. Your card was not charged again; please try later or ask your parent to pay.',
    purchasedTag: 'PAID',
    openOrderTag: 'IN AN OPEN PAYMENT',
    resumeTitle: 'Your payment for this shortlist is still open.',
    resumeBody: 'Paying now continues that same payment; nothing is charged twice.',
    linkClosed:
      'The payment link you created no longer works: the order behind it was closed. Create a new link if your parent should pay.',
    linkBlockedBySelf:
      'Your card payment from this page is still being confirmed. A parent link can be created only once that payment is settled, so nothing is paid twice.',
    payClosesLink:
      'You created a payment link for your parent. Paying here yourself closes that link: it stops working for your parent.',
    payClosesLinkAck: 'Pay myself instead',
    linkCreateNote: 'Creating a link closes any earlier payment link you sent: the old link stops working.',
    linkHidden:
      'A payment link for this shortlist already exists. For your security it can’t be shown again — make a new link to send it.',
    quoteExpired: 'Your quote expired, so the figures were refreshed. Please review them and confirm again.',
    unconfirmedRetry:
      'Pressing Pay again continues this same order — it never starts a second payment. We keep checking its status.',
    ttlLabel: 'Link valid for',
    paidByParent: 'Paid by your parent',
    referCopied: 'Invite code copied ✓',
    storyMatched: (n) =>
      n === 1 ? '1 European university matched ✓' : `${String(n)} European universities matched ✓`,
    storyScholarships: (n) => (n === 1 ? '1 scholarship path' : `${String(n)} scholarship paths`),
    storyZeroTuition: (n) => (n === 1 ? '1 €0-tuition option' : `${String(n)} €0-tuition options`),
    storyCountries: (n) => (n === 1 ? 'Matches in 1 country' : `Matches in ${String(n)} countries`),
    storyCaption: (season, host) =>
      `My ${season} public European university matches — 0% agency commission. ${host}`,
    storyShare: 'Share image…',
    storyFailed: 'The image could not be created. Try again.',
    storyAlt: 'Preview of your 9:16 eligibility story',
  },
  az: {
    bundleDiscount: (pct) => `Paket endirimi (-${String(pct)}%)`,
    payBtn: (eur, azn) => `${eur} Təhlükəsiz Ödə (≈ ${String(azn)} AZN) →`,
    removeItem: (name) => `${name} — siyahıdan çıxar`,
    payerGroup: 'Ödəyicinin seçimi',
    guardianTag: '<18 VALİDEYN / QƏYYUM İCAZƏSİ',
    guardianLaw: 'TsÜS · AR MM Maddə 30 · GDPR Art. 8',
    referTag: 'DƏVƏT ET VƏ QAZAN · €20 / €25 KREDİT',
    storyTag: 'ŞƏXSİ MƏLUMATSIZ PAYLAŞIM KARTI · 1080×1920',
    storyKicker: 'TƏSDİQLƏNMİŞ DÖVLƏT AB UYĞUNLUĞU',
    storyHeadline: (n) => `${String(n)} Avropa universiteti indi uyğundur ✓`,
    storyFootClaim: 'Sıfır şəxsi məlumat · 0% komissiya',
    declineTag: 'BANK ÖDƏNİŞİ SAXLADI · KARTDAN PUL ÇIXILMAYIB',
    close: 'Bağla',
    payerParentDesc: 'Kopyalamaq və ya Telegram-da paylaşmaq üçün 24 saatlıq təmiz link · Hesabsız',
    shareLink: 'Linki paylaş…',
    refCopy:
      'Şəxsi dəvət kodunu Telegram-da paylaş. Dostun ilk ödənişli müraciətini tamamlayan kimi kreditin avtomatik açılır.',
    referShareTelegram: 'Telegram-da paylaş',
    foundingBeta: 'Founding Beta endirimi',
    promoDiscount: 'Promo endirim',
    swapCredit: 'Dəyişdirmə krediti',
    promoCredit: 'Promo kredit',
    aznNote: '* Ödəniş EUR ilə tutulur; AZN məbləği təqribidir və bankının məzənnəsindən asılıdır.',
    loading: 'Siyahın qiymətləndirilir…',
    failed: 'Ödəniş səhifəsi yüklənmədi.',
    retry: 'Yenidən cəhd et',
    refusedTitle: 'Bu siyahı hələ ödənişə hazır deyil',
    priceChanged: 'Siyahının qiyməti dəyişib. Zəhmət olmasa yoxla və yenidən təsdiqlə.',
    confirming: '3D Secure təsdiqlənir…',
    settlingTitle: 'Ödənişin təsdiqlənir',
    settlingBody: 'Bankın ödənişi hələ təsdiqləyir. Bu səhifə özü yenilənəcək; qəbz e-poçtla gələcək.',
    payFailedTitle: 'Ödəniş tamamlanmadı',
    payFailedBody: 'Ödəniş həyata keçmədi. Yenidən cəhd edə bilərsən.',
    cardRefusedTitle: 'Kartın qəbul edilmədi',
    cardRefusedBody: 'Kart məlumatlarını yoxla və ya başqa kartla ödə.',
    unconfirmedTitle: 'Ödənişin statusunu təsdiqləyə bilmədik',
    unconfirmedBody:
      'Yenidən cəhd etməzdən əvvəl e-poçtunda qəbzi və bank tətbiqində ödənişi yoxla. Ödəniş keçibsə, bu səhifə və e-poçtun bunu göstərəcək.',
    unavailableTitle: 'Ödəniş forması yüklənmədi',
    unavailableBody: 'Səhifəni yenilə və ya bir az sonra yenidən cəhd et. Kartından heç nə tutulmayıb.',
    unavailableBodyRetry: 'Səhifəni yenilə və ya bir az sonra yenidən cəhd et.',
    support: 'Dəstəyə yaz',
    linkMinting: 'Təhlükəsiz ödəniş linkin yaradılır…',
    linkFailed: 'Ödəniş linki yaradılmadı.',
    linkWaiting: 'Valideyninin ödənişi gözlənilir. Ödəniş gələn kimi bu səhifə yenilənəcək.',
    linkReplace: 'Yeni link yarat (köhnəsi işləməyəcək)',
    linkReplaced: 'Yeni link hazırdır ✓ — köhnəsi artıq işləmir',
    linkExpired: 'Bu ödəniş linkinin vaxtı bitib. Valideyninə göndərmək üçün yenisini yarat.',
    linkCreate: 'Ödəniş linki yarat',
    alreadyPurchased:
      'Bu proqramlardan biri üçün artıq ödəmisən. O, Müraciətlər bölməsindədir; davam etmək üçün onu siyahıdan çıxar.',
    inOpenOrder: 'Bu proqramlardan biri başqa açıq ödənişdədir. Əvvəlcə həmin ödənişi tamamla və ya əvəz et.',
    attemptsExhausted:
      'Son 24 saatda kartla çox cəhd olub. Kartından yenidən pul çıxılmayıb; sonra yenidən cəhd et və ya valideyninə ödət.',
    purchasedTag: 'ÖDƏNİLİB',
    openOrderTag: 'AÇIQ ÖDƏNİŞDƏ',
    resumeTitle: 'Bu siyahı üçün ödənişin hələ açıqdır.',
    resumeBody: 'İndi ödəsən, həmin ödəniş davam edir; heç nə iki dəfə çıxılmır.',
    linkClosed:
      'Yaratdığın ödəniş linki artıq işləmir: onun sifarişi bağlanıb. Valideynin ödəməlidirsə, yeni link yarat.',
    linkBlockedBySelf:
      'Bu səhifədən kartla ödənişin hələ təsdiqlənir. Heç nə iki dəfə ödənilməsin deyə, valideyn linki yalnız bu ödəniş yekunlaşandan sonra yaradıla bilər.',
    payClosesLink:
      'Valideynin üçün ödəniş linki yaratmısan. Burada özün ödəsən, həmin link bağlanacaq və valideynin üçün işləməyəcək.',
    payClosesLinkAck: 'Bunun əvəzinə özüm ödəyim',
    linkCreateNote: 'Yeni link əvvəl göndərdiyin ödəniş linkini bağlayır: köhnə link işləməyəcək.',
    linkHidden:
      'Bu siyahı üçün ödəniş linki artıq var. Təhlükəsizlik üçün onu yenidən göstərə bilmirik — göndərmək üçün yeni link yarat.',
    quoteExpired:
      'Qiymət təklifinin vaxtı bitdi, rəqəmlər yeniləndi. Zəhmət olmasa yoxla və yenidən təsdiqlə.',
    unconfirmedRetry:
      'Yenidən «Ödə» düyməsini bassan, eyni sifariş davam edəcək — ikinci ödəniş başlamır. Statusu yoxlamağa davam edirik.',
    ttlLabel: 'Linkin qalan müddəti',
    paidByParent: 'Valideynin ödədi',
    referCopied: 'Dəvət kodu kopyalandı ✓',
    storyMatched: (n) => `${String(n)} Avropa universiteti uyğun gəldi ✓`,
    storyScholarships: (n) => `${String(n)} təqaüd yolu`,
    storyZeroTuition: (n) => `${String(n)} €0 təhsil haqqı seçimi`,
    storyCountries: (n) => `${String(n)} ölkədə uyğunluq`,
    storyCaption: (season, host) =>
      `${season} üçün dövlət Avropa universitetlərinə uyğunluqlarım — 0% agentlik komissiyası. ${host}`,
    storyShare: 'Şəkli paylaş…',
    storyFailed: 'Şəkil yaradılmadı. Yenidən cəhd et.',
    storyAlt: '9:16 uyğunluq hekayənin önizləməsi',
  },
  ru: {
    bundleDiscount: (pct) => `Пакетная скидка (-${String(pct)}%)`,
    payBtn: (eur, azn) => `Оплатить ${eur} безопасно (≈ ${String(azn)} AZN) →`,
    removeItem: (name) => `Убрать ${name}`,
    payerGroup: 'Кто платит',
    guardianTag: '<18 СОГЛАСИЕ РОДИТЕЛЯ / ОПЕКУНА',
    guardianLaw: 'TsÜS · ГК АР ст. 30 · GDPR ст. 8',
    referTag: 'ПРИГЛАСИ И ПОЛУЧИ · €20 / €25 КРЕДИТ',
    storyTag: 'КАРТОЧКА БЕЗ ЛИЧНЫХ ДАННЫХ · 1080×1920',
    storyKicker: 'ПРОВЕРЕННОЕ СООТВЕТСТВИЕ ГОС. ВУЗАМ ЕС',
    storyHeadline: (n) =>
      `${plural('ru', n, { one: '{n} европейский вуз', few: '{n} европейских вуза', many: '{n} европейских вузов', other: '{n} европейского вуза' })} уже доступны ✓`,
    storyFootClaim: 'Ноль личных данных · 0% комиссии',
    declineTag: 'БАНК ПРИОСТАНОВИЛ ПЛАТЁЖ · С КАРТЫ НЕ СПИСАНО',
    close: 'Закрыть',
    payerParentDesc: 'Чистая 24ч ссылка: скопировать или отправить в Telegram · Без входа',
    shareLink: 'Поделиться ссылкой…',
    refCopy:
      'Поделись личным кодом приглашения в Telegram. Бонус откроется автоматически после первой оплаченной заявки друга.',
    referShareTelegram: 'Отправить в Telegram',
    foundingBeta: 'Скидка Founding Beta',
    promoDiscount: 'Промо-скидка',
    swapCredit: 'Кредит за замену',
    promoCredit: 'Промо-кредит',
    aznNote: '* Списание в EUR; сумма в AZN приблизительная и зависит от курса твоего банка.',
    loading: 'Считаем стоимость списка…',
    failed: 'Не удалось загрузить оплату.',
    retry: 'Попробовать снова',
    refusedTitle: 'Этот список пока нельзя оплатить',
    priceChanged: 'Стоимость списка изменилась. Пожалуйста, проверь её и подтверди ещё раз.',
    confirming: 'Подтверждение 3D Secure…',
    settlingTitle: 'Платёж подтверждается',
    settlingBody: 'Банк ещё подтверждает платёж. Эта страница обновится сама; квитанция придёт на e-mail.',
    payFailedTitle: 'Оплата не завершена',
    payFailedBody: 'Платёж не прошёл. Можно попробовать ещё раз.',
    cardRefusedTitle: 'Карта не принята',
    cardRefusedBody: 'Проверь данные карты или оплати другой картой.',
    unconfirmedTitle: 'Не удалось подтвердить статус платежа',
    unconfirmedBody:
      'Прежде чем пробовать снова, проверь e-mail на наличие квитанции и приложение банка на наличие списания. Если платёж прошёл, это покажут эта страница и e-mail.',
    unavailableTitle: 'Форма оплаты не загрузилась',
    unavailableBody: 'Обнови страницу или попробуй чуть позже. С твоей карты ничего не списано.',
    unavailableBodyRetry: 'Обнови страницу или попробуй чуть позже.',
    support: 'Написать в поддержку',
    linkMinting: 'Создаём защищённую платёжную ссылку…',
    linkFailed: 'Не удалось создать платёжную ссылку.',
    linkWaiting: 'Ждём оплату от родителя. Страница обновится, как только платёж поступит.',
    linkReplace: 'Создать новую ссылку (старая перестанет работать)',
    linkReplaced: 'Новая ссылка готова ✓ — старая больше не работает',
    linkExpired: 'Срок действия ссылки истёк. Создай новую, чтобы отправить родителю.',
    linkCreate: 'Создать платёжную ссылку',
    alreadyPurchased:
      'Одна из этих программ уже оплачена. Она в разделе «Заявки»; убери её из списка, чтобы продолжить.',
    inOpenOrder: 'Одна из этих программ уже в другой открытой оплате. Сначала заверши или замени её.',
    attemptsExhausted:
      'Слишком много попыток оплаты картой за 24 часа. Карта повторно не списана; попробуй позже или попроси родителя оплатить.',
    purchasedTag: 'ОПЛАЧЕНО',
    openOrderTag: 'В ОТКРЫТОЙ ОПЛАТЕ',
    resumeTitle: 'Оплата этого списка ещё открыта.',
    resumeBody: 'Оплата сейчас продолжит ту же оплату; ничего не будет списано дважды.',
    linkClosed:
      'Созданная ссылка на оплату больше не работает: её заказ закрыт. Если платить будет родитель, создай новую ссылку.',
    linkBlockedBySelf:
      'Оплата картой с этой страницы ещё подтверждается. Ссылку для родителя можно создать только после её завершения, чтобы ничего не оплатить дважды.',
    payClosesLink:
      'Ты создал(а) ссылку на оплату для родителя. Если оплатить здесь самому, эта ссылка закроется и перестанет работать.',
    payClosesLinkAck: 'Оплатить самому',
    linkCreateNote: 'Новая ссылка закрывает ранее отправленную: старая ссылка перестанет работать.',
    linkHidden:
      'Платёжная ссылка для этого списка уже существует. В целях безопасности её нельзя показать снова — создай новую, чтобы отправить.',
    quoteExpired: 'Срок действия расчёта истёк, цифры обновлены. Пожалуйста, проверь их и подтверди ещё раз.',
    unconfirmedRetry:
      'Повторное нажатие «Оплатить» продолжит этот же заказ — второй платёж не создаётся. Мы продолжаем проверять его статус.',
    ttlLabel: 'Ссылка действует ещё',
    paidByParent: 'Оплачено родителем',
    referCopied: 'Код приглашения скопирован ✓',
    storyMatched: (n) =>
      `${plural('ru', n, {
        one: '{n} европейский вуз подобран',
        few: '{n} европейских вуза подобраны',
        many: '{n} европейских вузов подобраны',
        other: '{n} европейского вуза подобраны',
      })} ✓`,
    storyScholarships: (n) =>
      plural('ru', n, {
        one: '{n} путь к стипендии',
        few: '{n} пути к стипендии',
        other: '{n} путей к стипендии',
      }),
    storyZeroTuition: (n) =>
      plural('ru', n, {
        one: '{n} вариант с обучением за €0',
        few: '{n} варианта с обучением за €0',
        other: '{n} вариантов с обучением за €0',
      }),
    storyCountries: (n) => plural('ru', n, { one: 'Вузы в {n} стране', other: 'Вузы в {n} странах' }),
    storyCaption: (season, host) => `Мои вузы ЕС на ${season} — 0% агентской комиссии. ${host}`,
    storyShare: 'Поделиться изображением…',
    storyFailed: 'Не удалось создать изображение. Попробуй ещё раз.',
    storyAlt: 'Превью твоей 9:16 истории',
  },
};
