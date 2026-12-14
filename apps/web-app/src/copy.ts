import type { UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * Studio-authored UI microcopy of the student app (ADR-S-T7-17): the screens the founder mockups do not draw (e-mail code sign-in, the
 * 15 s Profile Gate, sessions, account deletion, loading and failure states, the interim panes of sections later parts build). Never
 * regulated text: consent, minor notice, EU-27 refusal, analytics label and deletion strings come only from `@prometheus/copy` (COPY-U1),
 * verbatim. The `satisfies` below keeps az/ru/en key-for-key identical (parity fitness). az/ru await native review (marketing) before T8.
 */
interface AppCopy {
  readonly signIn: {
    readonly or: string;
    readonly emailLabel: string;
    readonly emailSend: string;
    readonly emailSending: string;
    readonly emailInvalid: string;
    readonly codeInvalid: string;
    readonly codeLabel: string;
    readonly codeSentTo: (email: string) => string;
    readonly codeVerify: string;
    readonly codeVerifying: string;
    readonly codeResend: string;
    readonly codeOtherEmail: string;
    readonly language: string;
    readonly magicTitle: string;
    readonly magicMeta: string;
    readonly magicFailed: string;
    readonly backToSignIn: string;
    readonly magicConfirmMeta: string;
    readonly magicContinue: string;
    readonly magicSignedInMeta: string;
    readonly magicSwitch: string;
    readonly offlineTitle: string;
    readonly offlineBody: string;
    readonly offlineRetry: string;
    readonly cancelProvider: string;
  };
  readonly gate: {
    readonly step: (current: number, total: number) => string;
    readonly aboutTitle: string;
    readonly aboutMeta: string;
    readonly name: string;
    readonly nameHint: string;
    readonly nameLatinOnly: string;
    readonly dob: string;
    readonly dobInvalid: string;
    readonly placeTitle: string;
    readonly placeMeta: string;
    readonly citizenship: string;
    readonly residence: string;
    readonly choose: string;
    readonly countryMissing: string;
    readonly consentTitle: string;
    readonly consentMeta: string;
    readonly language: string;
    readonly optional: string;
    readonly terms: string;
    readonly privacy: string;
    readonly next: string;
    readonly back: string;
    readonly finish: string;
    readonly finishing: string;
    readonly euBack: string;
    readonly euLanding: string;
    readonly hashDrift: string;
  };
  readonly shell: {
    readonly portal: string;
    readonly loading: string;
    readonly loadFailed: string;
    readonly retry: string;
    readonly nonEu: string;
    readonly minor: string;
    readonly interimTitle: string;
    readonly interimBody: string;
    readonly counselorSoon: string;
    readonly feedbackSoon: string;
    readonly signOut: string;
    readonly aria: {
      readonly openNav: string;
      readonly closeNav: string;
      readonly railNav: string;
      readonly primaryNav: string;
      readonly languages: string;
      readonly collapse: string;
      readonly home: string;
      readonly cart: string;
      readonly counselor: string;
      readonly counselorRail: string;
      readonly newChat: string;
      readonly closeCounselor: string;
      readonly send: string;
      readonly settingsLanguages: string;
    };
  };
  readonly settings: {
    readonly remindersFixed: string;
    readonly sessionsTitle: string;
    readonly sessionsDesc: string;
    readonly thisDevice: string;
    readonly unknownDevice: string;
    readonly since: (date: string) => string;
    readonly revoke: string;
    readonly signOutHere: string;
    readonly deleteTitle: string;
    readonly deleteDesc: string;
    readonly keep: string;
    readonly deleted: string;
    readonly deletionCancelled: string;
    readonly saved: string;
  };
}

export const APP_COPY = {
  en: {
    signIn: {
      or: 'or',
      emailLabel: 'Email address',
      emailSend: 'Email me a sign-in code',
      emailSending: 'Sending the code…',
      emailInvalid: 'Enter a valid email address.',
      codeInvalid: 'Enter the 6 digits from the email.',
      codeLabel: '6-digit code',
      codeSentTo: (email) => `We sent a code to ${email}. It works for 10 minutes.`,
      codeVerify: 'Sign in',
      codeVerifying: 'Checking the code…',
      codeResend: 'Send a new code',
      codeOtherEmail: 'Use another email',
      language: 'Language',
      magicTitle: 'Signing you in',
      magicMeta: 'One moment — we are checking your sign-in link.',
      magicFailed: 'This sign-in link has expired or was already used. Ask for a new code below.',
      backToSignIn: 'Back to sign-in',
      magicConfirmMeta: 'Continue only if you asked for this sign-in link yourself.',
      magicContinue: 'Continue signing in',
      magicSignedInMeta: 'You are already signed in on this device. To use this link, sign out first.',
      magicSwitch: 'Sign out and continue',
      offlineTitle: 'We could not reach Prometheus',
      offlineBody: 'Check your connection and try again.',
      offlineRetry: 'Try again',
      cancelProvider: 'Cancel',
    },
    gate: {
      step: (current, total) => `${String(current).padStart(2, '0')} / ${String(total).padStart(2, '0')}`,
      aboutTitle: 'About you',
      aboutMeta: 'Your name exactly as in your passport, in Latin letters.',
      name: 'Full legal name (Latin letters)',
      nameHint: 'Example: Leyla Mammadova',
      nameLatinOnly: 'Use Latin letters only, as in your passport.',
      dob: 'Date of birth',
      dobInvalid: 'Enter a real date of birth.',
      placeTitle: 'Where you live',
      placeMeta: 'We use this to check which universities you can apply to.',
      citizenship: 'Citizenship',
      residence: 'Country of residence',
      choose: 'Choose a country',
      countryMissing: 'Choose a country.',
      consentTitle: 'Before we start',
      consentMeta: 'Read and tick what applies. Nothing is ticked for you.',
      language: 'Language of your account',
      optional: 'Optional',
      terms: 'Terms of Service',
      privacy: 'Privacy Policy',
      next: 'Continue',
      back: '← Back',
      finish: 'Open my portal',
      finishing: 'Saving…',
      euBack: '← Change my answers',
      euLanding: 'Back to prometheusedu.eu',
      hashDrift: 'This page is out of date. Reload it to see the current text before you agree.',
    },
    shell: {
      portal: 'PROMETHEUS PORTAL',
      loading: 'Loading your portal…',
      loadFailed: 'We could not load your portal.',
      retry: 'Try again',
      nonEu: 'Non-EU',
      minor: '<18',
      interimTitle: 'Opens after your intake',
      interimBody: 'This part of your portal fills in once your 4-minute intake is done.',
      counselorSoon: 'The counselor opens after your intake.',
      feedbackSoon: 'Feedback opens with your first results.',
      signOut: 'Sign out',
      aria: {
        openNav: 'Open navigation menu',
        closeNav: 'Close navigation menu',
        railNav: 'Portal navigation',
        primaryNav: 'Primary sections',
        languages: 'Language switcher',
        collapse: 'Collapse sidebar',
        home: 'Prometheus home',
        cart: 'Open shortlist checkout',
        counselor: 'Open AI Counselor',
        counselorRail: '24/7 AI Admissions Counselor',
        newChat: 'Start new chat',
        closeCounselor: 'Close AI Counselor',
        send: 'Send message',
        settingsLanguages: 'Settings language switcher',
      },
    },
    settings: {
      remindersFixed: 'Deadline check-ins are part of the service and stay on.',
      sessionsTitle: 'Signed-in devices',
      sessionsDesc: 'Sign out a device you do not recognise.',
      thisDevice: 'This device',
      unknownDevice: 'Unknown device',
      since: (date) => `Signed in ${date}`,
      revoke: 'Sign out',
      signOutHere: 'Sign out here',
      deleteTitle: 'Delete account',
      deleteDesc: 'Permanently erase your profile and documents.',
      keep: 'Keep my account',
      deleted: 'Your account has been deleted.',
      deletionCancelled: 'Account deletion cancelled.',
      saved: 'Saved',
    },
  },
  az: {
    signIn: {
      or: 'və ya',
      emailLabel: 'E-poçt ünvanı',
      emailSend: 'Giriş kodunu e-poçtuma göndər',
      emailSending: 'Kod göndərilir…',
      emailInvalid: 'Düzgün e-poçt ünvanı daxil et.',
      codeInvalid: 'E-poçtdakı 6 rəqəmi daxil et.',
      codeLabel: '6 rəqəmli kod',
      codeSentTo: (email) => `${email} ünvanına kod göndərdik. Kod 10 dəqiqə etibarlıdır.`,
      codeVerify: 'Daxil ol',
      codeVerifying: 'Kod yoxlanılır…',
      codeResend: 'Yeni kod göndər',
      codeOtherEmail: 'Başqa e-poçt',
      language: 'Dil',
      magicTitle: 'Daxil olursan',
      magicMeta: 'Bir an — giriş linkini yoxlayırıq.',
      magicFailed: 'Bu giriş linkinin vaxtı bitib və ya artıq istifadə olunub. Aşağıdan yeni kod istə.',
      backToSignIn: 'Girişə qayıt',
      magicConfirmMeta: 'Yalnız bu giriş linkini özün istəmisənsə davam et.',
      magicContinue: 'Girişə davam et',
      magicSignedInMeta: 'Bu cihazda artıq daxil olmusan. Bu linkdən istifadə etmək üçün əvvəlcə çıxış et.',
      magicSwitch: 'Çıxış et və davam et',
      offlineTitle: 'Prometheus-a qoşulmaq alınmadı',
      offlineBody: 'İnternet bağlantını yoxla və yenidən cəhd et.',
      offlineRetry: 'Yenidən cəhd et',
      cancelProvider: 'Ləğv et',
    },
    gate: {
      step: (current, total) => `${String(current).padStart(2, '0')} / ${String(total).padStart(2, '0')}`,
      aboutTitle: 'Özün haqqında',
      aboutMeta: 'Adın pasportdakı kimi, latın hərfləri ilə.',
      name: 'Tam adın (latın hərfləri ilə)',
      nameHint: 'Nümunə: Leyla Məmmədova',
      nameLatinOnly: 'Pasportdakı kimi yalnız latın hərflərindən istifadə et.',
      dob: 'Doğum tarixi',
      dobInvalid: 'Düzgün doğum tarixi daxil et.',
      placeTitle: 'Harada yaşayırsan',
      placeMeta: 'Bununla hansı universitetlərə müraciət edə biləcəyini yoxlayırıq.',
      citizenship: 'Vətəndaşlıq',
      residence: 'Yaşadığın ölkə',
      choose: 'Ölkə seç',
      countryMissing: 'Ölkə seç.',
      consentTitle: 'Başlamazdan əvvəl',
      consentMeta: 'Oxu və aid olanları işarələ. Heç nə sənin yerinə işarələnmir.',
      language: 'Hesabının dili',
      optional: 'İstəyə bağlı',
      terms: 'İstifadə Şərtləri',
      privacy: 'Məxfilik Siyasəti',
      next: 'Davam et',
      back: '← Geri',
      finish: 'Portalımı aç',
      finishing: 'Saxlanılır…',
      euBack: '← Cavablarımı dəyiş',
      euLanding: 'prometheusedu.eu saytına qayıt',
      hashDrift: 'Bu səhifə köhnəlib. Razılıq verməzdən əvvəl cari mətni görmək üçün səhifəni yenilə.',
    },
    shell: {
      portal: 'PROMETHEUS PORTALI',
      loading: 'Portalın yüklənir…',
      loadFailed: 'Portalını yükləyə bilmədik.',
      retry: 'Yenidən cəhd et',
      nonEu: 'Qeyri-Aİ',
      minor: '<18',
      interimTitle: 'Müsahibədən sonra açılır',
      interimBody: 'Portalının bu hissəsi 4 dəqiqəlik müsahibən bitəndən sonra dolur.',
      counselorSoon: 'Məsləhətçi müsahibədən sonra açılır.',
      feedbackSoon: 'Rəy bildirmək ilk nəticələrinlə açılır.',
      signOut: 'Çıxış',
      aria: {
        openNav: 'Naviqasiya menyusunu aç',
        closeNav: 'Naviqasiya menyusunu bağla',
        railNav: 'Portal naviqasiyası',
        primaryNav: 'Əsas bölmələr',
        languages: 'Dil seçimi',
        collapse: 'Yan paneli yığ',
        home: 'Prometheus ana səhifə',
        cart: 'Seçilmiş siyahını və ödənişi aç',
        counselor: 'AI Məsləhətçini aç',
        counselorRail: '24/7 AI qəbul məsləhətçisi',
        newChat: 'Yeni söhbət başlat',
        closeCounselor: 'AI Məsləhətçini bağla',
        send: 'Mesajı göndər',
        settingsLanguages: 'Ayarlarda dil seçimi',
      },
    },
    settings: {
      remindersFixed: 'Son tarix xatırlatmaları xidmətin bir hissəsidir və aktiv qalır.',
      sessionsTitle: 'Daxil olunmuş cihazlar',
      sessionsDesc: 'Tanımadığın cihazdan çıxış et.',
      thisDevice: 'Bu cihaz',
      unknownDevice: 'Naməlum cihaz',
      since: (date) => `Giriş: ${date}`,
      revoke: 'Çıxış et',
      signOutHere: 'Burada çıxış et',
      deleteTitle: 'Hesabı sil',
      deleteDesc: 'Profilini və sənədlərini həmişəlik sil.',
      keep: 'Hesabımı saxla',
      deleted: 'Hesabın silindi.',
      deletionCancelled: 'Hesabın silinməsi ləğv edildi.',
      saved: 'Saxlanıldı',
    },
  },
  ru: {
    signIn: {
      or: 'или',
      emailLabel: 'Электронная почта',
      emailSend: 'Прислать код для входа на почту',
      emailSending: 'Отправляем код…',
      emailInvalid: 'Введи правильный адрес почты.',
      codeInvalid: 'Введи 6 цифр из письма.',
      codeLabel: 'Код из 6 цифр',
      codeSentTo: (email) => `Мы отправили код на ${email}. Он действует 10 минут.`,
      codeVerify: 'Войти',
      codeVerifying: 'Проверяем код…',
      codeResend: 'Прислать новый код',
      codeOtherEmail: 'Другая почта',
      language: 'Язык',
      magicTitle: 'Выполняем вход',
      magicMeta: 'Секунду — проверяем ссылку для входа.',
      magicFailed: 'Срок действия ссылки истёк, или она уже использована. Запроси новый код ниже.',
      backToSignIn: 'Назад ко входу',
      magicConfirmMeta: 'Продолжай, только если ты сам(а) запрашивал(а) эту ссылку для входа.',
      magicContinue: 'Продолжить вход',
      magicSignedInMeta: 'Ты уже вошёл(ла) на этом устройстве. Чтобы использовать ссылку, сначала выйди.',
      magicSwitch: 'Выйти и продолжить',
      offlineTitle: 'Не удалось связаться с Prometheus',
      offlineBody: 'Проверь подключение и попробуй снова.',
      offlineRetry: 'Повторить',
      cancelProvider: 'Отмена',
    },
    gate: {
      step: (current, total) => `${String(current).padStart(2, '0')} / ${String(total).padStart(2, '0')}`,
      aboutTitle: 'О тебе',
      aboutMeta: 'Имя точно как в паспорте, латиницей.',
      name: 'Полное имя (латиницей)',
      nameHint: 'Например: Leyla Mammadova',
      nameLatinOnly: 'Только латинские буквы, как в паспорте.',
      dob: 'Дата рождения',
      dobInvalid: 'Укажи настоящую дату рождения.',
      placeTitle: 'Где ты живёшь',
      placeMeta: 'По этим данным мы проверяем, в какие вузы ты можешь подать заявку.',
      citizenship: 'Гражданство',
      residence: 'Страна проживания',
      choose: 'Выбери страну',
      countryMissing: 'Выбери страну.',
      consentTitle: 'Перед началом',
      consentMeta: 'Прочитай и отметь нужное. Ничего не отмечено за тебя.',
      language: 'Язык аккаунта',
      optional: 'Необязательно',
      terms: 'Условия использования',
      privacy: 'Политика конфиденциальности',
      next: 'Продолжить',
      back: '← Назад',
      finish: 'Открыть мой портал',
      finishing: 'Сохраняем…',
      euBack: '← Изменить ответы',
      euLanding: 'Вернуться на prometheusedu.eu',
      hashDrift: 'Страница устарела. Обнови её, чтобы увидеть актуальный текст, прежде чем соглашаться.',
    },
    shell: {
      portal: 'ПОРТАЛ PROMETHEUS',
      loading: 'Загружаем портал…',
      loadFailed: 'Не удалось загрузить портал.',
      retry: 'Повторить',
      nonEu: 'Не ЕС',
      minor: '<18',
      interimTitle: 'Откроется после интервью',
      interimBody: 'Этот раздел заполнится после твоего 4-минутного интервью.',
      counselorSoon: 'Консультант откроется после интервью.',
      feedbackSoon: 'Отзыв можно будет оставить после первых результатов.',
      signOut: 'Выйти',
      aria: {
        openNav: 'Открыть меню навигации',
        closeNav: 'Закрыть меню навигации',
        railNav: 'Навигация портала',
        primaryNav: 'Основные разделы',
        languages: 'Выбор языка',
        collapse: 'Свернуть боковую панель',
        home: 'Prometheus, главная',
        cart: 'Открыть выбор и оплату',
        counselor: 'Открыть ИИ-консультанта',
        counselorRail: 'ИИ-консультант по поступлению 24/7',
        newChat: 'Начать новый чат',
        closeCounselor: 'Закрыть ИИ-консультанта',
        send: 'Отправить сообщение',
        settingsLanguages: 'Выбор языка в настройках',
      },
    },
    settings: {
      remindersFixed: 'Напоминания о дедлайнах входят в сервис и всегда включены.',
      sessionsTitle: 'Устройства со входом',
      sessionsDesc: 'Выйди на устройстве, которое ты не узнаёшь.',
      thisDevice: 'Это устройство',
      unknownDevice: 'Неизвестное устройство',
      since: (date) => `Вход: ${date}`,
      revoke: 'Выйти',
      signOutHere: 'Выйти здесь',
      deleteTitle: 'Удалить аккаунт',
      deleteDesc: 'Безвозвратно удалить профиль и документы.',
      keep: 'Оставить аккаунт',
      deleted: 'Твой аккаунт удалён.',
      deletionCancelled: 'Удаление аккаунта отменено.',
      saved: 'Сохранено',
    },
  },
} as const satisfies Readonly<Record<UiLocale, AppCopy>>;

export type { AppCopy };
