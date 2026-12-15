import type { UiLocale } from '@prometheus/ui-tokens/primitives';

/**
 * Studio-authored UI microcopy of the public SEO wiki (T7 M-A2, ADR-S-T7-17): labels, headings and the not-found / unavailable lines. No
 * regulated text (no legal, consent, VAT or AI-disclosure string) appears on these pages; every FACT on them is API data. az/ru (and the
 * eligibility CTA in every locale, a conversion line) await native and marketing review before T8 (ARCHITECT-T7-PLAN UPSTREAM_FLAGS 5).
 * The interface forces the same keys in every locale; test/wiki.test.ts proves none is empty.
 */
export interface WikiText {
  readonly wiki: string;
  readonly breadcrumb: string;
  readonly hub: {
    readonly kicker: string;
    readonly title: string;
    readonly lead: string;
    readonly metaDescription: string;
    readonly countriesNav: string;
    readonly allIn: (country: string) => string;
    readonly empty: string;
  };
  readonly destination: {
    readonly title: (country: string) => string;
    readonly lead: (country: string) => string;
    readonly metaDescription: (country: string) => string;
    readonly empty: string;
    readonly rulesSources: string;
  };
  readonly university: {
    readonly programs: string;
    readonly metaDescription: (name: string, city: string | undefined) => string;
    readonly cityAndHousing: string;
    readonly livingCosts: string;
    readonly perMonth: string;
    readonly housing: (season: string | undefined) => string;
    readonly housingRent: string;
    readonly places: string;
    readonly officialHousing: string;
    readonly officialSite: string;
    readonly institution: Readonly<Record<string, string>>;
  };
  readonly program: {
    readonly metaDescription: (program: string, university: string) => string;
    readonly seasonTitle: (season: string) => string;
    readonly keyFacts: string;
    readonly tuition: string;
    readonly perYear: string;
    readonly window: string;
    readonly deadline: string;
    readonly docsDeadline: string;
    readonly classesStart: string;
    readonly portalFee: string;
    readonly english: string;
    readonly minLevel: string;
    readonly accepted: string;
    readonly alsoAccepted: string;
    readonly validFrom: (date: string) => string;
    readonly validUntil: (date: string) => string;
    readonly entrance: string;
    readonly mandatory: string;
    readonly optional: string;
    readonly scholarships: string;
    readonly officialPage: string;
    readonly aboutUniversity: string;
    readonly degree: Readonly<Record<string, string>>;
    readonly semesters: (n: number) => string;
    readonly ects: (n: number) => string;
    readonly taughtIn: (language: string) => string;
    readonly examKind: Readonly<Record<string, string>>;
    readonly exams: Readonly<Record<string, string>>;
  };
  readonly season: { readonly FALL: string; readonly SPRING: string };
  readonly depth: Readonly<Record<string, string>>;
  readonly depthNote: string;
  readonly sources: {
    readonly title: string;
    readonly lead: string;
    readonly retrieved: (date: string) => string;
    readonly verified: (date: string) => string;
    readonly source: (host: string) => string;
    readonly opensNewTab: string;
    readonly field: Readonly<
      Record<
        | 'tuition'
        | 'window'
        | 'english'
        | 'docs'
        | 'fee'
        | 'classes'
        | 'entrance'
        | 'scholarships'
        | 'housing'
        | 'university'
        | 'country',
        string
      >
    >;
    readonly other: string;
  };
  readonly count: {
    readonly universities: (n: number) => string;
    readonly programs: (n: number) => string;
  };
  readonly cta: {
    readonly title: string;
    readonly lead: string;
    readonly action: string;
    readonly browse: string;
  };
  readonly notFound: { readonly title: string; readonly lead: string; readonly back: string };
  readonly unavailable: { readonly title: string; readonly lead: string };
}

const plural =
  (locale: UiLocale, forms: Readonly<Partial<Record<Intl.LDMLPluralRule, string>>> & { other: string }) =>
  (n: number): string =>
    (forms[new Intl.PluralRules(locale).select(n)] ?? forms.other).replace('#', String(n));

const EXAMS = {
  IELTS_ACADEMIC: 'IELTS Academic',
  IELTS_GENERAL: 'IELTS General Training',
  TOEFL_IBT: 'TOEFL iBT',
  PTE_ACADEMIC: 'PTE Academic',
  CAMBRIDGE_FCE: 'Cambridge B2 First',
  CAMBRIDGE_CAE: 'Cambridge C1 Advanced',
  DUOLINGO: 'Duolingo English Test',
  SAT: 'SAT',
  TOLC_I: 'TOLC-I',
  TR_YOS: 'YÖS',
  GRE: 'GRE',
} as const;

export const WIKI: Readonly<Record<UiLocale, WikiText>> = {
  en: {
    wiki: 'Universities',
    breadcrumb: 'Breadcrumb',
    hub: {
      kicker: 'Verified university wiki',
      title: 'Universities, checked against their own pages',
      lead: 'Tuition, application windows and entry requirements for every programme we cover, each fact linked to the official page it comes from.',
      metaDescription:
        'Tuition, deadlines and entry requirements of European public universities, each fact linked to its official source.',
      countriesNav: 'Destinations',
      allIn: (country) => `All universities in ${country}`,
      empty: 'No university is published yet. Check back soon.',
    },
    destination: {
      title: (country) => `Universities in ${country}`,
      lead: (country) =>
        `Public universities in ${country} with verified programmes: tuition, deadlines and entry requirements from official sources.`,
      metaDescription: (country) =>
        `Verified tuition, deadlines and entry requirements of universities in ${country}, linked to official sources.`,
      empty: 'No university in this country is published yet.',
      rulesSources: 'Country rules',
    },
    university: {
      programs: 'Programmes',
      metaDescription: (name, city) =>
        `${name}${city === undefined ? '' : `, ${city}`}: verified programmes, tuition, deadlines and entry requirements with official sources.`,
      cityAndHousing: 'City and housing',
      livingCosts: 'Living costs',
      perMonth: 'per month',
      housing: (season) => (season === undefined ? 'University housing' : `University housing ${season}`),
      housingRent: 'Rent',
      places: 'places',
      officialHousing: 'Official housing information',
      officialSite: 'Official website',
      institution: { PUBLIC: 'Public university', PRIVATE: 'Private university' },
    },
    program: {
      metaDescription: (program, university) =>
        `${program} at ${university}: tuition, application deadline and entry requirements, verified against official sources.`,
      seasonTitle: (season) => `Intake ${season}`,
      keyFacts: 'Key facts',
      tuition: 'Tuition',
      perYear: 'per year',
      window: 'Application window',
      deadline: 'Application deadline',
      docsDeadline: 'Documents deadline',
      classesStart: 'Classes start',
      portalFee: 'University application fee',
      english: 'English requirements',
      minLevel: 'Minimum level',
      accepted: 'Accepted tests',
      alsoAccepted: 'Also accepted',
      validFrom: (date) => `from ${date}`,
      validUntil: (date) => `until ${date}`,
      entrance: 'Entrance requirements',
      mandatory: 'Mandatory',
      optional: 'Optional',
      scholarships: 'Scholarships and fee waivers',
      officialPage: 'Official programme page',
      aboutUniversity: 'About the university',
      degree: { BACHELOR: "Bachelor's", MASTER: "Master's" },
      semesters: plural('en', { one: '# semester', other: '# semesters' }),
      ects: (n) => `${String(n)} ECTS`,
      taughtIn: (language) => `Taught in ${language}`,
      examKind: {
        INTERVIEW: 'Interview',
        EXAM: 'Entrance exam',
        TEST: 'Entrance test',
        PORTFOLIO: 'Portfolio',
      },
      exams: { ...EXAMS, ONLINE_ENTRANCE_INTERVIEW: 'Online entrance interview' },
    },
    season: { FALL: 'Fall', SPRING: 'Spring' },
    depth: { DEEP_VERIFIED: 'Deep-verified', BASELINE: 'Baseline check' },
    depthNote: 'Verification',
    sources: {
      title: 'Official sources',
      lead: 'Every fact on this page comes from the university or a government page. Check the source before you apply.',
      retrieved: (date) => `retrieved ${date}`,
      verified: (date) => `Verified ${date}`,
      source: (host) => `Source: ${host}`,
      opensNewTab: '(opens in a new tab)',
      field: {
        tuition: 'Tuition',
        window: 'Application window',
        english: 'English requirements',
        docs: 'Documents deadline',
        fee: 'Application fee',
        classes: 'Classes start',
        entrance: 'Entrance requirements',
        scholarships: 'Scholarships',
        housing: 'Housing',
        university: 'University facts',
        country: 'Country rules',
      },
      other: 'Admission rules',
    },
    count: {
      universities: plural('en', { one: '# university', other: '# universities' }),
      programs: plural('en', { one: '# programme', other: '# programmes' }),
    },
    cta: {
      title: 'Do you qualify?',
      lead: 'See which of these programmes accept your diploma and grades.',
      action: 'Check my eligibility',
      browse: 'Browse all universities',
    },
    notFound: {
      title: 'Page not found',
      lead: 'This page does not exist or is not published.',
      back: 'Browse all universities',
    },
    unavailable: {
      title: 'The university wiki is unavailable right now',
      lead: 'Please try again in a minute.',
    },
  },
  az: {
    wiki: 'Universitetlər',
    breadcrumb: 'Naviqasiya yolu',
    hub: {
      kicker: 'Təsdiqlənmiş universitet bələdçisi',
      title: 'Universitetlər, öz rəsmi səhifələri ilə yoxlanılıb',
      lead: 'Əhatə etdiyimiz hər proqram üzrə təhsil haqqı, müraciət müddəti və qəbul tələbləri; hər fakt götürüldüyü rəsmi səhifəyə keçidlə.',
      metaDescription:
        'Avropa dövlət universitetlərinin təhsil haqqı, son tarixləri və qəbul tələbləri; hər fakt rəsmi mənbəyə keçidlə.',
      countriesNav: 'Ölkələr',
      allIn: (country) => `${country}: bütün universitetlər`,
      empty: 'Hələ heç bir universitet dərc olunmayıb. Tezliklə yenidən baxın.',
    },
    destination: {
      title: (country) => `${country}: universitetlər`,
      lead: (country) =>
        `${country} üzrə təsdiqlənmiş proqramları olan dövlət universitetləri: rəsmi mənbələrdən təhsil haqqı, son tarixlər və qəbul tələbləri.`,
      metaDescription: (country) =>
        `${country}: universitetlərin təsdiqlənmiş təhsil haqqı, son tarixləri və qəbul tələbləri, rəsmi mənbələrə keçidlə.`,
      empty: 'Bu ölkə üzrə hələ heç bir universitet dərc olunmayıb.',
      rulesSources: 'Ölkə qaydaları',
    },
    university: {
      programs: 'Proqramlar',
      metaDescription: (name, city) =>
        `${name}${city === undefined ? '' : `, ${city}`}: təsdiqlənmiş proqramlar, təhsil haqqı, son tarixlər və qəbul tələbləri, rəsmi mənbələrlə.`,
      cityAndHousing: 'Şəhər və yaşayış',
      livingCosts: 'Yaşayış xərcləri',
      perMonth: 'aylıq',
      housing: (season) =>
        season === undefined ? 'Universitet yataqxanası' : `Universitet yataqxanası ${season}`,
      housingRent: 'Kirayə',
      places: 'yer',
      officialHousing: 'Yataqxana üzrə rəsmi məlumat',
      officialSite: 'Rəsmi sayt',
      institution: { PUBLIC: 'Dövlət universiteti', PRIVATE: 'Özəl universitet' },
    },
    program: {
      metaDescription: (program, university) =>
        `${university}, ${program}: təhsil haqqı, müraciət son tarixi və qəbul tələbləri, rəsmi mənbələrlə yoxlanılıb.`,
      seasonTitle: (season) => `Qəbul: ${season}`,
      keyFacts: 'Əsas faktlar',
      tuition: 'Təhsil haqqı',
      perYear: 'illik',
      window: 'Müraciət müddəti',
      deadline: 'Müraciətin son tarixi',
      docsDeadline: 'Sənədlərin son tarixi',
      classesStart: 'Dərslərin başlanması',
      portalFee: 'Universitetə müraciət haqqı',
      english: 'İngilis dili tələbləri',
      minLevel: 'Minimum səviyyə',
      accepted: 'Qəbul edilən testlər',
      alsoAccepted: 'Həmçinin qəbul edilir',
      validFrom: (date) => `${date} tarixindən`,
      validUntil: (date) => `${date} tarixinədək`,
      entrance: 'Qəbul tələbləri',
      mandatory: 'Məcburi',
      optional: 'İstəyə bağlı',
      scholarships: 'Təqaüdlər və haqq güzəştləri',
      officialPage: 'Proqramın rəsmi səhifəsi',
      aboutUniversity: 'Universitet haqqında',
      degree: { BACHELOR: 'Bakalavr', MASTER: 'Magistr' },
      semesters: (n) => `${String(n)} semestr`,
      ects: (n) => `${String(n)} ECTS`,
      taughtIn: (language) => `Tədris dili: ${language}`,
      examKind: {
        INTERVIEW: 'Müsahibə',
        EXAM: 'Qəbul imtahanı',
        TEST: 'Qəbul testi',
        PORTFOLIO: 'Portfolio',
      },
      exams: { ...EXAMS, ONLINE_ENTRANCE_INTERVIEW: 'Onlayn qəbul müsahibəsi' },
    },
    season: { FALL: 'payız', SPRING: 'yaz' },
    depth: { DEEP_VERIFIED: 'Dərindən yoxlanılıb', BASELINE: 'İlkin yoxlama' },
    depthNote: 'Yoxlama',
    sources: {
      title: 'Rəsmi mənbələr',
      lead: 'Bu səhifədəki hər fakt universitetin və ya dövlət qurumunun səhifəsindən götürülüb. Müraciətdən əvvəl mənbəni yoxlayın.',
      retrieved: (date) => `götürülüb: ${date}`,
      verified: (date) => `Yoxlanılıb: ${date}`,
      source: (host) => `Mənbə: ${host}`,
      opensNewTab: '(yeni tabda açılır)',
      field: {
        tuition: 'Təhsil haqqı',
        window: 'Müraciət müddəti',
        english: 'İngilis dili tələbləri',
        docs: 'Sənədlərin son tarixi',
        fee: 'Müraciət haqqı',
        classes: 'Dərslərin başlanması',
        entrance: 'Qəbul tələbləri',
        scholarships: 'Təqaüdlər',
        housing: 'Yataqxana',
        university: 'Universitet faktları',
        country: 'Ölkə qaydaları',
      },
      other: 'Qəbul qaydaları',
    },
    count: {
      universities: (n) => `${String(n)} universitet`,
      programs: (n) => `${String(n)} proqram`,
    },
    cta: {
      title: 'Qəbul şansınız varmı?',
      lead: 'Bu proqramlardan hansının sizin attestat və qiymətlərinizi qəbul etdiyini görün.',
      action: 'Uyğunluğumu yoxla',
      browse: 'Bütün universitetlərə bax',
    },
    notFound: {
      title: 'Səhifə tapılmadı',
      lead: 'Bu səhifə mövcud deyil və ya dərc olunmayıb.',
      back: 'Bütün universitetlərə bax',
    },
    unavailable: {
      title: 'Universitet bələdçisi hazırda əlçatan deyil',
      lead: 'Bir dəqiqədən sonra yenidən cəhd edin.',
    },
  },
  ru: {
    wiki: 'Университеты',
    breadcrumb: 'Навигационная цепочка',
    hub: {
      kicker: 'Проверенный справочник университетов',
      title: 'Университеты, сверенные с их официальными страницами',
      lead: 'Стоимость обучения, сроки подачи и требования к поступлению по каждой программе, которую мы охватываем; каждый факт со ссылкой на официальную страницу.',
      metaDescription:
        'Стоимость обучения, дедлайны и требования к поступлению в государственные университеты Европы; каждый факт со ссылкой на официальный источник.',
      countriesNav: 'Страны',
      allIn: (country) => `${country}: все университеты`,
      empty: 'Пока не опубликовано ни одного университета. Загляните позже.',
    },
    destination: {
      title: (country) => `${country}: университеты`,
      lead: (country) =>
        `${country}: государственные университеты с проверенными программами; стоимость, сроки и требования из официальных источников.`,
      metaDescription: (country) =>
        `${country}: проверенные стоимость обучения, дедлайны и требования к поступлению в университеты со ссылками на официальные источники.`,
      empty: 'По этой стране пока не опубликовано ни одного университета.',
      rulesSources: 'Правила страны',
    },
    university: {
      programs: 'Программы',
      metaDescription: (name, city) =>
        `${name}${city === undefined ? '' : `, ${city}`}: проверенные программы, стоимость обучения, дедлайны и требования к поступлению с официальными источниками.`,
      cityAndHousing: 'Город и жильё',
      livingCosts: 'Расходы на жизнь',
      perMonth: 'в месяц',
      housing: (season) =>
        season === undefined ? 'Общежития университета' : `Общежития университета ${season}`,
      housingRent: 'Аренда',
      places: 'мест',
      officialHousing: 'Официальная информация о жилье',
      officialSite: 'Официальный сайт',
      institution: { PUBLIC: 'Государственный университет', PRIVATE: 'Частный университет' },
    },
    program: {
      metaDescription: (program, university) =>
        `${program}, ${university}: стоимость обучения, дедлайн подачи и требования к поступлению, сверенные с официальными источниками.`,
      seasonTitle: (season) => `Набор: ${season}`,
      keyFacts: 'Главное',
      tuition: 'Стоимость обучения',
      perYear: 'в год',
      window: 'Приём заявок',
      deadline: 'Дедлайн подачи',
      docsDeadline: 'Дедлайн документов',
      classesStart: 'Начало занятий',
      portalFee: 'Сбор университета за заявку',
      english: 'Требования к английскому',
      minLevel: 'Минимальный уровень',
      accepted: 'Принимаемые тесты',
      alsoAccepted: 'Также принимаются',
      validFrom: (date) => `с ${date}`,
      validUntil: (date) => `до ${date}`,
      entrance: 'Вступительные требования',
      mandatory: 'Обязательно',
      optional: 'Необязательно',
      scholarships: 'Стипендии и льготы по оплате',
      officialPage: 'Официальная страница программы',
      aboutUniversity: 'Об университете',
      degree: { BACHELOR: 'Бакалавриат', MASTER: 'Магистратура' },
      semesters: plural('ru', { one: '# семестр', few: '# семестра', other: '# семестров' }),
      ects: (n) => `${String(n)} ECTS`,
      taughtIn: (language) => `Язык обучения: ${language}`,
      examKind: {
        INTERVIEW: 'Собеседование',
        EXAM: 'Вступительный экзамен',
        TEST: 'Вступительный тест',
        PORTFOLIO: 'Портфолио',
      },
      exams: { ...EXAMS, ONLINE_ENTRANCE_INTERVIEW: 'Онлайн-собеседование' },
    },
    season: { FALL: 'осень', SPRING: 'весна' },
    depth: { DEEP_VERIFIED: 'Глубокая проверка', BASELINE: 'Базовая проверка' },
    depthNote: 'Проверка',
    sources: {
      title: 'Официальные источники',
      lead: 'Каждый факт на этой странице взят со страницы университета или госоргана. Сверьтесь с источником перед подачей.',
      retrieved: (date) => `получено ${date}`,
      verified: (date) => `Проверено ${date}`,
      source: (host) => `Источник: ${host}`,
      opensNewTab: '(откроется в новой вкладке)',
      field: {
        tuition: 'Стоимость обучения',
        window: 'Приём заявок',
        english: 'Требования к английскому',
        docs: 'Дедлайн документов',
        fee: 'Сбор за заявку',
        classes: 'Начало занятий',
        entrance: 'Вступительные требования',
        scholarships: 'Стипендии',
        housing: 'Жильё',
        university: 'Факты об университете',
        country: 'Правила страны',
      },
      other: 'Правила приёма',
    },
    count: {
      universities: plural('ru', {
        one: '# университет',
        few: '# университета',
        other: '# университетов',
      }),
      programs: plural('ru', { one: '# программа', few: '# программы', other: '# программ' }),
    },
    cta: {
      title: 'Вы проходите?',
      lead: 'Узнайте, какие из этих программ принимают ваш аттестат и оценки.',
      action: 'Проверить мои шансы',
      browse: 'Все университеты',
    },
    notFound: {
      title: 'Страница не найдена',
      lead: 'Такой страницы нет или она не опубликована.',
      back: 'Все университеты',
    },
    unavailable: {
      title: 'Справочник университетов сейчас недоступен',
      lead: 'Попробуйте ещё раз через минуту.',
    },
  },
};
