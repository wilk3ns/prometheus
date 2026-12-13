import type { UiLocale } from '@prometheus/ui-tokens/primitives';

/**
 * Feedback microcopy.
 *
 * `BANK` is VERBATIM from docs/11 §8 "Canonical Multilingual Micro-Copy Bank" (vault pin 48798e0): students are addressed with `sən` / `ты`,
 * parents with `Siz` / `Вы`. The Co-Pilot rows are not carried (Co-Pilot permanently dropped, ENG-T7 1.1). Chip labels are carried without
 * reason codes: docs/11 §2.1 lists the codes per touchpoint but does not pair them with the labels, so each consuming surface pairs them
 * (UPSTREAM flag raised in the M-0.3 hand-back); the Parent Pulse pairing below is the one exception it needs now.
 *
 * `UI` is studio-authored control microcopy (ADR-S-T7-17), az/ru pending native review (ARCHITECT-T7-PLAN UPSTREAM_FLAGS 5).
 */

type Tri = Readonly<Record<UiLocale, string>>;
type TriList = Readonly<Record<UiLocale, readonly string[]>>;

export const BANK = {
  'common.ai_badge': { az: 'AI Köməkçi', ru: 'AI-помощник', en: 'AI Assistant' },
  'common.pii_hint_student': {
    az: 'Nəyi düzəldək? (Pasport, FİN, kart və ya şifrə yazma)',
    ru: 'Что исправить? (Не пиши паспорт, карту или пароли)',
    en: "What should we fix? (Don't include passport, card, or passwords)",
  },
  'common.pii_hint_parent': {
    az: 'Qeydiniz (kart, pasport və ya şəxsi məlumat yazmayın)',
    ru: 'Ваш комментарий (не указывайте карту, паспорт или личные данные)',
    en: 'Optional note (do not include card, passport, or personal IDs)',
  },
  'voice.prompt': {
    az: 'Səsli AI məlumatlarını düz başa düşdü?',
    ru: 'Голосовой AI всё понял точно?',
    en: 'Did the voice AI get everything right?',
  },
  'voice.pos': { az: 'Bəli, dəqiq idi', ru: 'Да, всё точно', en: 'Yes, spot on' },
  'voice.neg': { az: 'Xeyr, nəsə səhv idi', ru: 'Нет, была ошибка', en: 'Something was off' },
  'wiki.trigger': { az: '⚑ Nəsə səhv görünür?', ru: '⚑ Что-то не сходится?', en: '⚑ Something look off?' },
  'vlm.reject_prompt': {
    az: 'Bu AI yoxlaması düzgün idi?',
    ru: 'Эта AI-проверка сработала точно?',
    en: 'Was this AI check accurate?',
  },
  'vlm.pos': { az: 'Bəli, düzəldirəm', ru: 'Да, исправлю', en: "Yes, I'll fix it" },
  'vlm.neg': { az: 'Xeyr, sənəd düzgündür', ru: 'Нет, документ в порядке', en: 'No, my document is valid' },
  'counselor.prompt': {
    az: 'Bu AI cavabı kömək etdi?',
    ru: 'Этот ответ AI помог?',
    en: 'Was this AI reply helpful?',
  },
  'counselor.pos': { az: 'Kömək etdi', ru: 'Помогло', en: 'Helpful' },
  'counselor.neg': { az: 'Dəqiq deyildi', ru: 'Не совсем', en: 'Not quite' },
  'parent_pay.prompt': {
    az: 'Ödəniş prosesi və şərtlər Sizin üçün tam aydın oldu?',
    ru: 'Процесс оплаты и разбивка стоимости были полностью понятны для Вас?',
    en: 'Were the payment process and fee breakdown completely clear?',
  },
  'handover.prompt': {
    az: 'Prometheus ilə müraciət yolun necə keçdi?',
    ru: 'Как прошёл твой путь с Prometheus?',
    en: 'How did your journey with Prometheus feel?',
  },
  'handover.pos': { az: 'Əla keçdi', ru: 'Всё прошло отлично', en: 'Smooth & helpful' },
  'handover.neg': { az: 'Yaxşılaşdırıla bilərdi', ru: 'Можно было лучше', en: 'Could be improved' },
} as const satisfies Readonly<Record<string, Tri>>;

export const BANK_CHIPS = {
  'voice.chips': {
    az: ['Ləhcəmi / dilimi tutmadı', 'GPA / attestat səhvdir', 'Gecikdi / kəsildi', 'Sualıma cavab vermədi'],
    ru: [
      'Не понял язык / акцент',
      'Ошибка в GPA / аттестате',
      'Тормозил / оборвался',
      'Не ответил на вопрос',
    ],
    en: ['Missed language / accent', 'Wrong GPA / Attestat', 'Too slow / cut off', "Didn't answer question"],
  },
  'wiki.chips': {
    az: ['Dedlayn / rüsum səhvdir', '11-illik qaydası səhvdir', 'Sənəd tələbi aydın deyil', 'Link köhnəlib'],
    ru: [
      'Неверный дедлайн / сбор',
      'Ошибка по 11-летнему аттестату',
      'Требование непонятно',
      'Ссылка устарела',
    ],
    en: ['Wrong deadline / fee', '11-yr Attestat rule wrong', 'Doc rule unclear', 'Link broken / outdated'],
  },
  'vlm.chips': {
    az: ['Möhür / e-Apostil görünür', 'Tarix / ad / bal səhv oxundu', 'Sənəd növü düzgündür'],
    ru: ['Печать / e-Апостиль видны', 'Ошибся в дате / имени / балле', 'Тип документа верный'],
    en: ['Stamp / e-Apostille visible', 'Misread date / name / score', 'Document type is correct'],
  },
  'counselor.chips': {
    az: ['Rəsmi mənbə çatışmır', 'Sualımı anlamadı', 'Canlı mütəxəssis lazımdır'],
    ru: ['Нет официального источника', 'Не понял вопрос', 'Нужен живой специалист'],
    en: ['Missing official source', 'Misunderstood question', 'Need a human specialist'],
  },
  'parent_pay.scale': {
    az: ['Tam aydın', 'Sualım qaldı', 'Çətinlik yaşadım'],
    ru: ['Всё понятно', 'Остался вопрос', 'Была сложность'],
    en: ['Completely clear', 'Have a question', 'Hit an issue'],
  },
  'parent_pay.chips': {
    az: ['Rəsmi universitet rüsumları', 'ƏDV / rəsmi qaimə', 'Kart / 3DS2', 'Növbəti addımlar'],
    ru: ['Официальные сборы вузов', 'НДС / инвойс', 'Карта / 3DS2', 'Следующие шаги'],
    en: ['Official uni fees', 'VAT / EU invoice', 'Card / 3DS2', "Child's next steps"],
  },
} as const satisfies Readonly<Record<string, TriList>>;

/**
 * The Parent Pulse chips paired with docs/11 §2.1 S3 reason codes, in `parent_pay.chips` order. [DERIVED] docs/11 names four codes
 * (`CARD_3DS_FRICTION`, `VAT_OR_FEE_UNCLEAR`, `GUARDIAN_STEP_CONFUSING`, `NEXT_STEPS_UNCLEAR`) but its chips are fees / VAT / card / next
 * steps: both fee chips map to `VAT_OR_FEE_UNCLEAR` and no chip carries `GUARDIAN_STEP_CONFUSING` (UPSTREAM flag in the M-0.3 hand-back).
 */
export const PARENT_CHIP_CODES = [
  'VAT_OR_FEE_UNCLEAR',
  'VAT_OR_FEE_UNCLEAR',
  'CARD_3DS_FRICTION',
  'NEXT_STEPS_UNCLEAR',
] as const;

interface StudentUi {
  readonly thanks: string;
  readonly sent: string;
  readonly reasons: string;
  readonly send: string;
  readonly skip: string;
  readonly notNow: string;
  readonly failed: string;
  readonly retry: string;
}

interface ParentUi {
  readonly thanks: string;
  readonly sent: string;
  readonly reasons: string;
  readonly send: string;
  readonly gone: string;
  readonly failed: string;
}

export const UI: Readonly<Record<UiLocale, { readonly student: StudentUi; readonly parent: ParentUi }>> = {
  en: {
    student: {
      thanks: '✓ Saved. Thank you for helping us check this.',
      sent: '✓ Sent. We will look into it.',
      reasons: 'What was off?',
      send: 'Send',
      skip: 'Send without details',
      notNow: 'Not now',
      failed: 'Could not send. Try again.',
      retry: 'Try again',
    },
    parent: {
      thanks: '✓ Thank you for your answer.',
      sent: '✓ Thank you. Your note has been sent to our team.',
      reasons: 'What was unclear?',
      send: 'Send',
      gone: 'This feedback link has expired or has already been used.',
      failed: 'Could not send. Please try again.',
    },
  },
  az: {
    student: {
      thanks: '✓ Yadda saxlandı. Yoxlamağa kömək etdiyin üçün sağ ol.',
      sent: '✓ Göndərildi. Buna mütləq baxacağıq.',
      reasons: 'Nə səhv idi?',
      send: 'Göndər',
      skip: 'Detalsız göndər',
      notNow: 'İndi yox',
      failed: 'Göndərmək alınmadı. Yenidən cəhd et.',
      retry: 'Yenidən cəhd et',
    },
    parent: {
      thanks: '✓ Cavabınız üçün təşəkkür edirik.',
      sent: '✓ Təşəkkür edirik. Qeydiniz komandamıza göndərildi.',
      reasons: 'Nə aydın olmadı?',
      send: 'Göndərin',
      gone: 'Bu rəy keçidinin müddəti bitib və ya o, artıq istifadə olunub.',
      failed: 'Göndərmək mümkün olmadı. Yenidən cəhd edin.',
    },
  },
  ru: {
    student: {
      thanks: '✓ Сохранено. Спасибо, что помогаешь нам проверить.',
      sent: '✓ Отправлено. Мы обязательно разберёмся.',
      reasons: 'Что было не так?',
      send: 'Отправить',
      skip: 'Отправить без деталей',
      notNow: 'Не сейчас',
      failed: 'Не удалось отправить. Попробуй ещё раз.',
      retry: 'Попробовать снова',
    },
    parent: {
      thanks: '✓ Спасибо за ваш ответ.',
      sent: '✓ Спасибо. Ваш комментарий передан нашей команде.',
      reasons: 'Что было непонятно?',
      send: 'Отправить',
      gone: 'Срок действия этой ссылки истёк, или она уже была использована.',
      failed: 'Не удалось отправить. Попробуйте ещё раз.',
    },
  },
};

/** docs/11 ADR-11.3: 350 characters at most, the counter warns from 280. */
export const NOTE_MAX_CHARS = 350;
export const NOTE_SOFT_CHARS = 280;
