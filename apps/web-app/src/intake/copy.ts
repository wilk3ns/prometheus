import type { UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * Studio microcopy of the intake (ADR-S-T7-17) for what vault mockup/call.* does not draw: the states a real conversation has (ready,
 * microphone, connecting, reconnecting, ended, not connected), the start control, the slot labels and values of the server's slot catalog
 * the mockup's sample stages do not name, and the completion panel's real-data lines. Never regulated text (AI disclosure, minor notice:
 * COPY-U1 only). az/ru await native review (marketing). The `satisfies` keeps the three locales key-for-key identical.
 */
export interface IntakeCopy {
  readonly status: {
    readonly idle: string;
    readonly mic: string;
    readonly starting: string;
    readonly connecting: string;
    readonly reconnecting: string;
    readonly ended: string;
    readonly error: string;
    readonly chat: string;
    /** R4b M-17: what a screen reader hears once the call is live (the orb's speaking / listening flips are not announced) */
    readonly live: string;
  };
  readonly start: string;
  readonly retry: string;
  readonly micBlocked: string;
  readonly silenceHint: string;
  readonly chatPlaceholder: string;
  readonly readingProfile: string;
  readonly channelTitle: string;
  readonly telegram: string;
  readonly identityNote: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly values: Readonly<Record<string, string>>;
  readonly perYear: string;
  readonly perMonth: string;
  readonly planned: string;
  readonly matchChip: (count: number) => string;
  readonly matchCopy: string;
  readonly noMatches: string;
  readonly reach: string;
  readonly portalLink: string;
  readonly startIntake: string;
  readonly invalid: string;
  /** R4b M-16: the agent-side notice when the server withheld a chat reply (studio draft, data-copy-pending until marketing issues it) */
  readonly replyWithheld: string;
  /** R4b N-L: the back link asks before it ends a running voice call (the one free call) */
  readonly leaveCallConfirm: string;
  /** accessible names the mockup sets in English only (its `aria-label`s) */
  readonly aria: {
    readonly rail: string;
    readonly controls: string;
    readonly transcript: string;
    readonly language: string;
    readonly live: string;
    readonly ledger: string;
    readonly feedback: string;
    readonly rating: string;
    readonly reasons: string;
  };
  readonly feedbackFailed: string;
}

export const INTAKE_COPY: Readonly<Record<UiLocale, IntakeCopy>> = {
  en: {
    status: {
      idle: 'READY',
      mic: 'MICROPHONE',
      starting: 'STARTING',
      connecting: 'CONNECTING',
      reconnecting: 'RECONNECTING',
      ended: 'CALL ENDED',
      error: 'NOT CONNECTED',
      chat: 'SILENT CHAT',
      live: 'Call connected',
    },
    start: 'Start the call',
    retry: 'Try again',
    micBlocked:
      'Your microphone is blocked or missing. Continue right away in Silent Chat — nothing is lost.',
    silenceHint: 'Take your time — speak when ready, or switch to Silent Chat.',
    chatPlaceholder: 'Type your answer…',
    readingProfile: 'Reading your profile…',
    channelTitle: 'Telegram',
    telegram: 'Telegram',
    identityNote: 'From your sign-up details',
    labels: {
      diploma_country: 'Diploma country',
      years_of_schooling: 'School years',
      expected_diploma_month: 'Diploma expected',
      prior_emi_pct: 'Taught in English',
      target_season: 'Intake',
      instruction_languages: 'Study languages',
      open_to_scholarships: 'Scholarships',
      household_income_under_25k_eur: 'Household income under €25k',
      monthly_living_budget_eur: 'Living budget',
    },
    values: {
      CIS_11YR_ATTESTAT: '11-year attestat',
      BACHELOR_DEGREE: "Bachelor's degree",
      UNI_1YR_COMPLETED: 'Attestat + 1 university year',
      IB: 'IB Diploma',
      A_LEVEL: 'A-Levels',
      ISSUED: 'Issued',
      IN_PROGRESS: 'In progress',
      BACHELOR: 'Bachelor',
      MASTER: 'Master',
      YES: 'Yes',
      NO: 'No',
      UNKNOWN: 'Not sure',
      true: 'Yes',
      false: 'No',
      az: 'Azerbaijani',
      ru: 'Russian',
      en: 'English',
      tr: 'Turkish',
    },
    perYear: '/yr',
    perMonth: '/mo',
    planned: 'planned',
    matchChip: (count) => `✓ ${String(count)} verified matches · 0% Commission`,
    matchCopy: 'Your eligibility check is done. Your full shortlist and roadmap are in your portal.',
    noMatches: 'No programme fits every rule yet. Your portal shows what to change.',
    reach: 'Reach',
    portalLink: 'Open Student Portal (Stage 2) →',
    startIntake: 'Start your 4-minute intake',
    invalid: 'Check this value.',
    replyWithheld:
      "I can't answer that one here. What you've told me so far is saved — please go on, or put it another way.",
    leaveCallConfirm: 'Leave now? This ends your call.',
    aria: {
      rail: 'Question progress list',
      controls: 'Call controls',
      transcript: 'Silent chat transcript',
      language: 'Language switcher',
      live: 'Live admissions interview',
      ledger: 'Verified profile summary',
      feedback: 'Profile accuracy feedback',
      rating: 'Accuracy rating',
      reasons: 'Diagnostic reasons',
    },
    feedbackFailed: 'Not sent — please try again.',
  },
  az: {
    status: {
      idle: 'HAZIR',
      mic: 'MİKROFON',
      starting: 'BAŞLAYIR',
      connecting: 'QOŞULUR',
      reconnecting: 'YENİDƏN QOŞULUR',
      ended: 'ZƏNG BİTDİ',
      error: 'QOŞULMADI',
      chat: 'SƏSSİZ ÇAT',
      live: 'Zəng qoşuldu',
    },
    start: 'Zəngə başla',
    retry: 'Yenidən cəhd et',
    micBlocked: 'Mikrofon bloklanıb və ya yoxdur. Dərhal Səssiz Çatda davam et — heç nə itmir.',
    silenceHint: 'Tələsmə — hazır olanda danış və ya Səssiz Çata keç.',
    chatPlaceholder: 'Cavabını yaz…',
    readingProfile: 'Profilin oxunur…',
    channelTitle: 'Telegram',
    telegram: 'Telegram',
    identityNote: 'Qeydiyyat məlumatlarından',
    labels: {
      diploma_country: 'Diplom ölkəsi',
      years_of_schooling: 'Məktəb illəri',
      expected_diploma_month: 'Diplom gözlənilir',
      prior_emi_pct: 'İngiliscə tədris',
      target_season: 'Qəbul dövrü',
      instruction_languages: 'Təhsil dilləri',
      open_to_scholarships: 'Təqaüdlər',
      household_income_under_25k_eur: 'Ailə gəliri €25k-dan az',
      monthly_living_budget_eur: 'Yaşayış büdcəsi',
    },
    values: {
      CIS_11YR_ATTESTAT: '11 illik attestat',
      BACHELOR_DEGREE: 'Bakalavr diplomu',
      UNI_1YR_COMPLETED: 'Attestat + 1 il universitet',
      IB: 'IB Diplomu',
      A_LEVEL: 'A-Level',
      ISSUED: 'Verilib',
      IN_PROGRESS: 'Davam edir',
      BACHELOR: 'Bakalavr',
      MASTER: 'Magistr',
      YES: 'Bəli',
      NO: 'Xeyr',
      UNKNOWN: 'Əmin deyiləm',
      true: 'Bəli',
      false: 'Xeyr',
      az: 'Azərbaycan dili',
      ru: 'Rus dili',
      en: 'İngilis dili',
      tr: 'Türk dili',
    },
    perYear: '/il',
    perMonth: '/ay',
    planned: 'planlaşdırılır',
    matchChip: (count) => `✓ ${String(count)} təsdiqlənmiş uyğunluq · 0% komissiya`,
    matchCopy: 'Uyğunluq yoxlaması tamamlandı. Tam siyahın və yol xəritən portaldadır.',
    noMatches: 'Hələ bütün qaydalara uyğun proqram yoxdur. Portal nəyi dəyişməli olduğunu göstərir.',
    reach: 'Çətin',
    portalLink: 'Tələbə Portalını Aç (Mərhələ 2) →',
    startIntake: '4 dəqiqəlik müsahibəyə başla',
    invalid: 'Bu dəyəri yoxla.',
    replyWithheld:
      'Buna burada cavab verə bilmirəm. İndiyədək dediklərin yadda saxlanıldı — davam et və ya başqa cür yaz.',
    leaveCallConfirm: 'İndi çıxırsan? Bu, zəngini bitirəcək.',
    aria: {
      rail: 'Sualların siyahısı',
      controls: 'Zəng idarəsi',
      transcript: 'Səssiz çat yazışması',
      language: 'Dil seçimi',
      live: 'Canlı qəbul müsahibəsi',
      ledger: 'Profil xülasəsi',
      feedback: 'Profilin dəqiqliyi barədə rəy',
      rating: 'Dəqiqlik qiyməti',
      reasons: 'Səbəblər',
    },
    feedbackFailed: 'Göndərilmədi — yenidən cəhd et.',
  },
  ru: {
    status: {
      idle: 'ГОТОВО',
      mic: 'МИКРОФОН',
      starting: 'ЗАПУСК',
      connecting: 'ПОДКЛЮЧЕНИЕ',
      reconnecting: 'ПЕРЕПОДКЛЮЧЕНИЕ',
      ended: 'ЗВОНОК ЗАВЕРШЁН',
      error: 'НЕТ СВЯЗИ',
      chat: 'ТИХИЙ ЧАТ',
      live: 'Звонок подключён',
    },
    start: 'Начать звонок',
    retry: 'Повторить',
    micBlocked: 'Микрофон заблокирован или не найден. Продолжи сразу в Тихом чате — ничего не потеряется.',
    silenceHint: 'Не спеши — говори, когда будешь готов(а), или переключись в Тихий чат.',
    chatPlaceholder: 'Напиши ответ…',
    readingProfile: 'Читаем твой профиль…',
    channelTitle: 'Telegram',
    telegram: 'Telegram',
    identityNote: 'Из данных регистрации',
    labels: {
      diploma_country: 'Страна диплома',
      years_of_schooling: 'Лет обучения',
      expected_diploma_month: 'Диплом ожидается',
      prior_emi_pct: 'Обучение на английском',
      target_season: 'Набор',
      instruction_languages: 'Языки обучения',
      open_to_scholarships: 'Стипендии',
      household_income_under_25k_eur: 'Доход семьи до €25k',
      monthly_living_budget_eur: 'Бюджет на жизнь',
    },
    values: {
      CIS_11YR_ATTESTAT: 'Аттестат (11 лет)',
      BACHELOR_DEGREE: 'Диплом бакалавра',
      UNI_1YR_COMPLETED: 'Аттестат + 1 курс вуза',
      IB: 'Диплом IB',
      A_LEVEL: 'A-Level',
      ISSUED: 'Выдан',
      IN_PROGRESS: 'В процессе',
      BACHELOR: 'Бакалавриат',
      MASTER: 'Магистратура',
      YES: 'Да',
      NO: 'Нет',
      UNKNOWN: 'Не уверен(а)',
      true: 'Да',
      false: 'Нет',
      az: 'Азербайджанский',
      ru: 'Русский',
      en: 'Английский',
      tr: 'Турецкий',
    },
    perYear: '/год',
    perMonth: '/мес',
    planned: 'планируется',
    matchChip: (count) => `✓ ${String(count)} проверенных совпадений · 0% комиссии`,
    matchCopy: 'Проверка соответствия завершена. Полный список и план — в твоём портале.',
    noMatches: 'Пока ни одна программа не подходит по всем правилам. Портал покажет, что изменить.',
    reach: 'Сложно',
    portalLink: 'Открыть портал студента (Этап 2) →',
    startIntake: 'Начать 4-минутное интервью',
    invalid: 'Проверь это значение.',
    replyWithheld:
      'На это я здесь ответить не могу. Всё, что ты уже рассказал, сохранено — продолжай или сформулируй иначе.',
    leaveCallConfirm: 'Выйти сейчас? Звонок завершится.',
    aria: {
      rail: 'Список вопросов',
      controls: 'Управление звонком',
      transcript: 'Переписка в тихом чате',
      language: 'Выбор языка',
      live: 'Живое интервью',
      ledger: 'Сводка профиля',
      feedback: 'Отзыв о точности профиля',
      rating: 'Оценка точности',
      reasons: 'Причины',
    },
    feedbackFailed: 'Не отправлено — попробуй ещё раз.',
  },
};
