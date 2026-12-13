// Verbatim landing copy from vault `marketing/04-multilingual-copy-and-creative-bank.md` (pin 48798e0; ENG-T7 §2, ADR-S-T7-17), extracted
// byte-for-byte by a one-off script and re-verified against the vault by test/content.test.ts whenever PROMETHEUS_VAULT_DIR is set. Markdown
// emphasis (`**`, `*`, backticks) is kept as written and rendered by `inline.ts` into <strong>/<em>/monospace, never as HTML.
//
// WITHHELD (UPSTREAM_FLAG, never paraphrased): every marketing/04 line that advertises permanently dropped scope (FD-2026-11-25B, ENG-T7
// 1.1 item 4: zero Chrome Co-Pilot, zero managed @unimailbox.eu inbox, zero WhatsApp Cloud runtime) is left out until marketing re-issues
// it: §1.2 Subheadline (all three locales: Co-Pilot), §1.3 all three steps (WhatsApp delivery / managed inbox / Co-Pilot), §1.4 row
// "Portal Logins & Inbox" (180-day managed-mailbox forwarding), §1.5 FAQ 2 (Co-Pilot), FAQ 5 (portal pre-fill, superseded by the Stage 6
// pack / FO-T6-1) and FAQ 6 (payment link sent on WhatsApp).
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

/** marketing/04 §1.1 Trust Micro-Bar. */
export const TRUST_BAR: ByLocale<string> = {
  az: 'Estonian OÜ · 0% Agentlik Komissiyası · İtaliya · Almaniya · Polşa · Macarıstan · Türkiyə',
  ru: 'Estonian OÜ · 0% агентских комиссий · Италия · Германия · Польша · Венгрия · Турция',
  en: 'Estonian OÜ · 0% Agency Commission · Italy · Germany · Poland · Hungary · Turkey',
};

export interface HeroCopy {
  readonly eyebrow: string;
  readonly title: string;
  readonly cta: string;
  readonly secondary: string;
  readonly reassurance: string;
}

/** marketing/04 §1.2 (the Subheadline is withheld: see the file header). */
export const HERO: ByLocale<HeroCopy> = {
  az: {
    eyebrow: 'AZƏRBAYCAN VƏ MDB TƏLƏBƏLƏRİ ÜÇÜN · 2026/2027 QƏBUL MÖVSÜMÜ',
    title: 'Avropa universitetlərinə agentliksiz, səhvsiz və 10 dəfə sərfəli müraciət et.',
    cta: 'Pulsuz Uyğunluq Zənginə Başla →',
    secondary: 'Səssiz çatla davam et',
    reassurance: '30 saniyəlik qeydiyyat · Kart tələb olunmur · Rəsmi universitet mənbələri ilə',
  },
  ru: {
    eyebrow: 'ДЛЯ АБИТУРИЕНТОВ ИЗ АЗЕРБАЙДЖАНА И СНГ · СЕЗОН 2026/2027',
    title: 'Поступай в университеты Европы без агентств, без ошибок и в 10 раз дешевле.',
    cta: 'Начать бесплатный звонок →',
    secondary: 'Или пройти в текстовом чате',
    reassurance: 'Регистрация за 30 секунд · Без привязки карты · Проверено по официальным сайтам вузов',
  },
  en: {
    eyebrow: 'BUILT FOR AZERBAIJAN & CIS APPLICANTS · 2026/2027 INTAKE',
    title:
      'Apply to top European universities—without $3,500 agencies, hidden commissions, or fatal mistakes.',
    cta: 'Start Free Eligibility Call →',
    secondary: 'Prefer text? Switch to chat',
    reassurance: '30-second signup · No card required · Every rule backed by official university citations',
  },
};

export interface ComparisonCopy {
  readonly title: string;
  readonly header: readonly [string, string, string];
  readonly rows: readonly (readonly [string, string, string])[];
}

/** marketing/04 §1.4 Agency vs. Prometheus strip (the "Portal Logins & Inbox" row is withheld: see the file header). */
export const COMPARISON: ByLocale<ComparisonCopy> = {
  az: {
    title: 'Niyə 4,000 AZN ödəməyəsən?',
    header: ['Meyar', 'Ənənəvi Bakı Agentlikləri', '**prometheus.**'],
    rows: [
      [
        '**Xidmət haqqı**',
        '`2,500 – 6,000 AZN` (qeyri-şəffaf paketlər)',
        '**Tək müraciət €49–€95 · Smart 3–4 Universitet Paketi ~€236–€259 (orta €249 · `≈ 468 AZN`, 18% ƏDV daxil · 5+ uni -15%)**',
      ],
      [
        '**Universitet komissiyası**',
        'Tez-tez komissiya verən özəl universitetlərə yönləndirir',
        '**0% komissiya** — yalnız sənin balına və büdcənə ən uyğun rəsmi seçimlər',
      ],
      [
        '**Məlumatın dəqiqliyi**',
        'Köhnə Excel cədvəlləri və şifahi vədlər',
        '**Hər qayda rəsmi universitet linki və sitatı ilə təsdiqlənib**',
      ],
      [
        '**Rəsmi universitet rüsumları**',
        'Çox vaxt ümumi məbləğin içində gizlədilir',
        '**100% ayrı və şəffaf** — Uni-Assist / portal rüsumunu birbaşa universitetə ödəyirsən',
      ],
      [
        '**Uyğunsuzluq olarsa?**',
        'Ödəniş adətən geri qaytarılmır',
        '**Dərin yoxlamada uyğunsuzluq çıxsa: 100% dərhal dəyişdirmə krediti və ya geri ödəniş**',
      ],
    ],
  },
  ru: {
    title: 'Зачем платить агентству 4 000 AZN?',
    header: ['Критерий', 'Обычные агентства в Баку', '**prometheus.**'],
    rows: [
      [
        '**Стоимость услуг**',
        '`2 500 – 6 000 AZN` за пакет',
        '**€49–€95 за подачу · Смарт-пакет 3–4 вуза ~€236–€259 (в среднем €249 · `≈ 468 AZN`, НДС 18% включён · 5+ вузов -15%)**',
      ],
      [
        '**Скрытые комиссии вузов**',
        'Часто направляют в платные частные вузы-партнёры',
        '**0% комиссий** — подбираем лучшие государственные и рейтинговые вузы',
      ],
      [
        '**Актуальность требований**',
        'Устаревшие таблицы прошлого года',
        '**Каждое требование со ссылкой и цитатой с официального сайта вуза**',
      ],
      [
        '**Официальные сборы вузов**',
        'Часто зашиты в непрозрачную смету',
        '**Всегда отдельно и честно** — сбор Uni-Assist / вуза платишь напрямую порталу',
      ],
      [
        '**Если вуз окажется недоступен?**',
        'Деньги обычно не возвращают',
        '**100% мгновенный кредит на замену вуза или полный возврат за эту подачу**',
      ],
    ],
  },
  en: {
    title: 'Why pay $3,500 for spreadsheets?',
    header: ['Criteria', 'Traditional Admission Agencies', '**prometheus.**'],
    rows: [
      [
        '**Service Fee**',
        '`$2,500 – $6,000` opaque retainers',
        '**VAT-inclusive EUR tiers (€49–€95/app · Smart 3–4 Uni Portfolio ~€236–€259, avg €249 / ≈ 468 AZN · 5+ apps -15%)**',
      ],
      [
        '**University Commissions**',
        'Incentivized to steer toward commission-paying private schools',
        '**0% university commission** — strictly merit, fit & budget',
      ],
      [
        '**Requirement Accuracy**',
        'Outdated spreadsheets and verbal guesses',
        '**Dual-verified official university URLs & verbatim citations**',
      ],
      [
        '**Official University Fees**',
        'Often bundled with hidden markups',
        '**Always separate** — paid directly by you on official university portals',
      ],
      [
        '**Post-Payment Ineligibility**',
        'Non-refundable retainers',
        '**Instant 100% Swap Credit or 100% Partial Refund**',
      ],
    ],
  },
};

export interface FaqItem {
  readonly id: string;
  /** The question line as written, bold markers included (the whole line is bold in the source). */
  readonly q: string;
  readonly a: string;
}

/** marketing/04 §1.5 FAQ 1, 3 and 4 (FAQ 2, 5 and 6 are withheld: see the file header). */
export const FAQ: ByLocale<readonly FaqItem[]> = {
  az: [
    {
      id: 'faq-1',
      q: '**11 illik Azərbaycan attestatı ilə Almaniya və İtaliyaya müraciət edə bilərəm?**',
      a: 'Bir çox Avropa universitetləri bakalavr üçün 12 illik təhsil tələb edir — amma bu, yolun bağlı olması demək deyil. Ölkə və universitetdən asılı olaraq ya 1 il Azərbaycanda universitet oxumaqla, ya Foundation / Studienkolleg proqramı ilə, ya da Polşa/Macarıstan/Türkiyənin birbaşa qəbul edən universitetlərinə müraciət edə bilərsən. Prometheus bunu ödənişdən *əvvəl* dəqiq hesablayır ki, uyğun olmayan portala boşuna rüsum ödəməyəsən.',
    },
    {
      id: 'faq-3',
      q: '**Universitetlərin öz müraciət rüsumları (məsələn, Uni-Assist €75) qiymətə daxildirmi?**',
      a: 'Xeyr — və bu, tam şəffaflıq üçündür. Prometheus heç vaxt rəsmi universitet rüsumlarını öz hesabına yığmır və üzərinə faiz qoymur. Sən bu rüsumu (əgər seçdiyin universitet tələb edirsə) müraciət anında birbaşa universitetin rəsmi portalında ödəyirsən. Ödənişdən öncə təxmini rüsumları aydın göstəririk.',
    },
    {
      id: 'faq-4',
      q: '**Prometheus hansı şirkətə məxsusdur və onlayn ödəniş etibarlıdırmı?**',
      a: 'Prometheus Avropa İttifaqında — **Estoniyada rəsmi qeydiyyatdan keçmiş şirkət (Estonian OÜ)** tərəfindən idarə olunur. Bütün ödənişlər qlobal **Stripe** sistemi vasitəsilə (Apple Pay, Google Pay, Visa/Mastercard **3D Secure 2** qorunması ilə) həyata keçirilir və Sizə rəsmi Avropa qaiməsi (invoice) təqdim olunur.',
    },
  ],
  ru: [
    {
      id: 'faq-1',
      q: '**Можно ли поступить в Германию или Италию с 11-летним аттестатом из Азербайджана?**',
      a: 'Во многих вузах ЕС для прямого бакалавриата требуется 12 лет обучения — но варианты есть всегда: 1 курс местного вуза, Foundation / Studienkolleg или прямое поступление в вузы Польши, Венгрии и Турции. Prometheus проверяет твоё соответствие по правилам конкретного вуза *до оплаты*, чтобы ты не потерял сбор портала впустую.',
    },
    {
      id: 'faq-3',
      q: '**Включены ли официальные сборы самих вузов (например, Uni-Assist €75)?**',
      a: 'Нет — ради полной прозрачности. Prometheus никогда не собирает официальные сборы вузов через себя и не делает на них наценку. Если выбранный вуз берёт сбор за рассмотрение, ты оплачиваешь его напрямую на портале университета в момент подачи. Все ожидаемые сборы мы показываем заранее.',
    },
    {
      id: 'faq-4',
      q: '**Кто стоит за Prometheus и безопасно ли оплачивать картой онлайн?**',
      a: 'Prometheus управляется официальной европейской компанией, зарегистрированной в **Эстонии (Estonian OÜ)**. Все платежи проходят через международный шлюз **Stripe** (Apple Pay, Google Pay, Visa/Mastercard с защитой **3D Secure 2**), с выдачей официального европейского инвойса.',
    },
  ],
  en: [
    {
      id: 'faq-1',
      q: '**Can I apply to Germany or Italy with an 11-year CIS Attestat?**',
      a: "Many EU public universities require 12 years of schooling for direct Bachelor's entry—meaning you may need 1 year of local university, a Foundation year, or *Studienkolleg*, whereas many Polish, Hungarian, and Turkish universities accept 11-year diplomas directly. Prometheus checks exact diploma equivalency *before* you pay a single euro.",
    },
    {
      id: 'faq-3',
      q: '**Are official university portal fees (like Uni-Assist €75) included?**',
      a: "No—for complete transparency. Prometheus never escrows or marks up official university fees. You pay them directly on the university's official portal during submission, and we display every expected official fee upfront before checkout.",
    },
    {
      id: 'faq-4',
      q: '**Who operates Prometheus and is online payment safe?**',
      a: 'Prometheus is operated by a registered European legal entity (**Estonian OÜ**). All payments are processed securely via **Stripe** with Apple Pay, Google Pay, and Visa/Mastercard **3D Secure 2**, with an official EU invoice issued automatically.',
    },
  ],
};

/** The comparison-row labels withheld in each locale (asserted by test/content.test.ts so the withholding stays explicit). */
export const WITHHELD_COMPARISON_ROWS: ByLocale<string> = {
  az: '**Portal şifrələri & e-poçt**',
  ru: '**Доступ к порталам и почте**',
  en: '**Portal Logins & Inbox**',
};
