import type { ReasonCode } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * Matches-view text the vault mockup draws through FUNCTIONS (its `cart.programs`, `toast.added`, `toast.removed`: ported as functions
 * with the mockup's own words; ru plurals through Intl.PluralRules, an i18n correction of the mockup's `n < 5` rule) and the studio
 * microcopy for what a real match list has and the mockup's sample does not: the server's eligibility reason codes, the loading / error
 * / no-match states and the server's offer kinds. Studio text is never regulated text; az/ru await native review (marketing) and every
 * studio line renders with `data-copy-pending` (release-pending marker, web-surfaces fitness).
 */
export interface MatchesCopy {
  readonly programs: (n: number) => string;
  readonly added: (name: string) => string;
  readonly removed: (name: string) => string;
  /** the mockup's country filter "All" (dashboard.html, not in its COPY dictionary) */
  readonly allCountries: string;
  readonly loading: string;
  readonly failed: string;
  readonly retry: string;
  readonly noMatchesTitle: string;
  readonly noMatchesBody: string;
  /** the cart pill when the server applies the Founding Beta campaign (`campaign.label_key` campaign.founding_beta) */
  readonly foundingBeta: string;
  /** the cart bar while the server prices the shortlist */
  readonly pricing: string;
  /** an eligible program the server attached no reason to */
  readonly noFlags: string;
  readonly reasons: Readonly<Record<ReasonCode, string>>;
  readonly aria: { readonly countries: string; readonly tiers: string; readonly cart: string };
}

const plural = (locale: UiLocale, n: number, forms: Partial<Record<Intl.LDMLPluralRule, string>>): string =>
  (forms[new Intl.PluralRules(locale).select(n)] ?? forms.other ?? '').replace('{n}', String(n));

export const MATCHES_COPY: Readonly<Record<UiLocale, MatchesCopy>> = {
  en: {
    programs: (n) => (n === 1 ? '1 program' : `${n} programs`),
    added: (name) => `Added ${name} to shortlist`,
    removed: (name) => `Removed ${name} from shortlist`,
    allCountries: 'All',
    loading: 'Loading your verified matches…',
    failed: 'Your matches could not be loaded.',
    retry: 'Try again',
    noMatchesTitle: 'No verified matches yet',
    noMatchesBody:
      'Finish your 4-minute intake and your matches appear here, each checked against official rules.',
    foundingBeta: 'FOUNDING BETA',
    pricing: 'Pricing your shortlist…',
    noFlags: 'Meets every rule we hold for this program this season.',
    reasons: {
      FOUNDATION_OR_1YR_REQUIRED: 'Needs a foundation year or a first university year before entry.',
      NATIONAL_RECOGNITION_REQUIRED: 'Your diploma needs national recognition in this country.',
      CALENDAR_CRUNCH_WARNING: 'The deadline is close: documents must move fast.',
      CURRICULUM_ECTS_CHECK: 'Your previous studies are checked against the required credits.',
      SYLLABUS_CHECK_AT_STAGE_5: 'Your subjects are checked against the syllabus when you apply.',
      EXEMPT_VIA_EMI: 'English certificate waived: your schooling was taught in English.',
      MISSING_ENGLISH_B2_CERT: 'An English certificate at B2 or above is still needed.',
      ENTRANCE_EXAM_OR_INTERVIEW_REQUIRED: 'An entrance exam or interview is part of admission.',
      SCHOLARSHIP_DEPENDENT: 'Affordable for you with a scholarship.',
      BUDGET_STRETCH: 'Tuition is above your stated budget.',
      GPA_STRETCH: 'Your grades are below the usual admitted range.',
      MINOR_UNDER_18_CONSENTS: 'Under 18: parental consents are needed.',
      MINOR_CONSENTS_UNVERIFIED: 'Under 18: the consent list is not fully verified yet.',
      MINOR_AGE_VERIFY_ACADEMIC_CALENDAR: 'Under 18: check your age against the academic calendar.',
      RU_SECTOR_TRANSLATION_EXEMPT: 'Translation of Russian-language documents is not required.',
      BANK_TRANSFER_ONLY: 'The university accepts bank transfer only.',
      LIVING_BUDGET_WARNING: 'Living costs in this city may exceed your budget.',
    },
    aria: { countries: 'Filter by country', tiers: 'Filter by fit tier', cart: 'Shortlist summary' },
  },
  az: {
    programs: (n) => `${n} proqram`,
    added: (name) => `${name} siyahıya əlavə olundu`,
    removed: (name) => `${name} siyahıdan silindi`,
    allCountries: 'Hamısı',
    loading: 'Təsdiqlənmiş uyğunluqların yüklənir…',
    failed: 'Uyğunluqlarını yükləmək alınmadı.',
    retry: 'Yenidən cəhd et',
    noMatchesTitle: 'Hələ təsdiqlənmiş uyğunluq yoxdur',
    noMatchesBody:
      '4 dəqiqəlik müsahibəni bitir — uyğunluqların burada görünəcək, hər biri rəsmi qaydalarla yoxlanılmış.',
    foundingBeta: 'FOUNDING BETA',
    pricing: 'Siyahının qiyməti hesablanır…',
    noFlags: 'Bu mövsüm bu proqram üçün bildiyimiz bütün qaydalara uyğunsan.',
    reasons: {
      FOUNDATION_OR_1YR_REQUIRED: 'Qəbuldan əvvəl hazırlıq ili və ya universitetin birinci ili tələb olunur.',
      NATIONAL_RECOGNITION_REQUIRED: 'Diplomun bu ölkədə tanınmalıdır.',
      CALENDAR_CRUNCH_WARNING: 'Son tarix yaxındır: sənədlər tez hazırlanmalıdır.',
      CURRICULUM_ECTS_CHECK: 'Əvvəlki təhsilin tələb olunan kreditlərlə yoxlanılır.',
      SYLLABUS_CHECK_AT_STAGE_5: 'Fənlərin müraciət zamanı proqramla müqayisə olunur.',
      EXEMPT_VIA_EMI: 'İngilis dili sertifikatı tələb olunmur: təhsilin ingilis dilində olub.',
      MISSING_ENGLISH_B2_CERT: 'Ən azı B2 səviyyəli ingilis dili sertifikatı lazımdır.',
      ENTRANCE_EXAM_OR_INTERVIEW_REQUIRED: 'Qəbula giriş imtahanı və ya müsahibə daxildir.',
      SCHOLARSHIP_DEPENDENT: 'Təqaüdlə büdcənə uyğundur.',
      BUDGET_STRETCH: 'Təhsil haqqı göstərdiyin büdcədən yüksəkdir.',
      GPA_STRETCH: 'Qiymətlərin adətən qəbul olunanlardan aşağıdır.',
      MINOR_UNDER_18_CONSENTS: '18 yaşdan kiçiksən: valideyn razılıqları lazımdır.',
      MINOR_CONSENTS_UNVERIFIED: '18 yaşdan kiçiksən: razılıq siyahısı hələ tam yoxlanılmayıb.',
      MINOR_AGE_VERIFY_ACADEMIC_CALENDAR: '18 yaşdan kiçiksən: yaşını akademik təqvimlə yoxla.',
      RU_SECTOR_TRANSLATION_EXEMPT: 'Rus dilində olan sənədlərin tərcüməsi tələb olunmur.',
      BANK_TRANSFER_ONLY: 'Universitet yalnız bank köçürməsi qəbul edir.',
      LIVING_BUDGET_WARNING: 'Bu şəhərdə yaşayış xərcləri büdcəni keçə bilər.',
    },
    aria: {
      countries: 'Ölkəyə görə filtr',
      tiers: 'Uyğunluq səviyyəsinə görə filtr',
      cart: 'Siyahının xülasəsi',
    },
  },
  ru: {
    programs: (n) => plural('ru', n, { one: '{n} программа', few: '{n} программы', other: '{n} программ' }),
    added: (name) => `${name} добавлен в список`,
    removed: (name) => `${name} удалён из списка`,
    allCountries: 'Все',
    loading: 'Загружаем проверенные совпадения…',
    failed: 'Не удалось загрузить совпадения.',
    retry: 'Повторить',
    noMatchesTitle: 'Проверенных совпадений пока нет',
    noMatchesBody:
      'Пройди 4-минутное интервью — совпадения появятся здесь, каждое проверено по официальным правилам.',
    foundingBeta: 'FOUNDING BETA',
    pricing: 'Считаем стоимость списка…',
    noFlags: 'Ты подходишь по всем правилам этой программы на этот сезон.',
    reasons: {
      FOUNDATION_OR_1YR_REQUIRED: 'Нужен подготовительный год или первый курс вуза до поступления.',
      NATIONAL_RECOGNITION_REQUIRED: 'Диплом должен быть признан в этой стране.',
      CALENDAR_CRUNCH_WARNING: 'Дедлайн близко: документы нужно готовить быстро.',
      CURRICULUM_ECTS_CHECK: 'Предыдущее обучение сверяется с требуемыми кредитами.',
      SYLLABUS_CHECK_AT_STAGE_5: 'Предметы сверяются с программой при подаче.',
      EXEMPT_VIA_EMI: 'Сертификат по английскому не нужен: обучение было на английском.',
      MISSING_ENGLISH_B2_CERT: 'Нужен сертификат по английскому уровня B2 или выше.',
      ENTRANCE_EXAM_OR_INTERVIEW_REQUIRED: 'Поступление включает экзамен или собеседование.',
      SCHOLARSHIP_DEPENDENT: 'По бюджету подходит при стипендии.',
      BUDGET_STRETCH: 'Стоимость обучения выше твоего бюджета.',
      GPA_STRETCH: 'Оценки ниже обычного проходного уровня.',
      MINOR_UNDER_18_CONSENTS: 'Тебе меньше 18: нужны согласия родителей.',
      MINOR_CONSENTS_UNVERIFIED: 'Тебе меньше 18: список согласий ещё не проверен полностью.',
      MINOR_AGE_VERIFY_ACADEMIC_CALENDAR: 'Тебе меньше 18: сверь возраст с академическим календарём.',
      RU_SECTOR_TRANSLATION_EXEMPT: 'Перевод документов на русском не требуется.',
      BANK_TRANSFER_ONLY: 'Вуз принимает только банковский перевод.',
      LIVING_BUDGET_WARNING: 'Расходы на жизнь в этом городе могут превысить бюджет.',
    },
    aria: { countries: 'Фильтр по стране', tiers: 'Фильтр по уровню', cart: 'Сводка списка' },
  },
};
