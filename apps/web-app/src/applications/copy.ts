import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type { DocumentPhase } from './api';

/**
 * STUDIO text of the application workspace: the states vault mockup/dashboard.html does not draw (its Applications view draws only the
 * pre-checkout card and one unlocked card per paid program with a four-task list). Never regulated text: the Art. 9 consent, the on-arrival
 * health line and every document issue are COPY-U1 (`regulated()`). Every line renders with `data-copy-pending` (release-pending marker,
 * web-surfaces fitness); az/ru await native review (marketing). Informal sən / ты, as the portal mockup. No figure is written here.
 */
export interface AppsCopy {
  readonly loading: string;
  readonly failed: string;
  readonly retry: string;
  readonly none: string;
  readonly noneBody: string;
  readonly status: Readonly<Record<string, string>>;
  readonly timeline: readonly string[];
  readonly timelineLabel: string;
  readonly resolvingBody: string;
  readonly opsReviewBody: string;
  readonly deadline: (date: string) => string;
  readonly docsDue: (date: string) => string;
  readonly progress: (done: number, total: number) => string;
  readonly phase: Readonly<Record<DocumentPhase, string>>;
  readonly phaseNote: Readonly<Record<DocumentPhase, string>>;
  readonly optional: string;
  readonly tag: {
    readonly missing: string;
    readonly revision: string;
    readonly validated: string;
    readonly waived: string;
    readonly onArrival: string;
    readonly uploading: string;
    readonly checking: string;
    readonly glance: string;
    readonly rejected: string;
    readonly pades: string;
  };
  readonly upload: string;
  readonly replace: string;
  readonly dropHint: string;
  readonly limits: string;
  readonly cancel: string;
  readonly preparing: string;
  readonly uploadingPct: (pct: number) => string;
  readonly confirming: string;
  readonly validating: string;
  readonly validatingLong: string;
  readonly validated: string;
  readonly glanceBody: string;
  readonly rejectedBody: string;
  readonly rejectedGeneric: string;
  readonly revisionBody: string;
  readonly waivedBody: string;
  readonly tooLarge: string;
  readonly empty: string;
  readonly failedStep: Readonly<Record<'url' | 'put' | 'confirm' | 'status', string>>;
  readonly frozen: string;
  readonly art9Title: string;
  readonly art9Decline: string;
  readonly art9Declined: string;
  readonly open: string;
  readonly expand: (name: string) => string;
  readonly portal: string;
  readonly sources: string;
  readonly stage6Title: string;
  readonly stage6Body: string;
  readonly essayReview: string;
  readonly essayReviewing: string;
  readonly essayTitle: string;
  readonly essayTag: string;
  readonly essayOverall: string;
  readonly essayComments: string;
  readonly essayNone: string;
  readonly essayCategory: Readonly<Record<string, string>>;
  readonly essayClose: string;
  readonly redeemWorking: string;
  readonly redeemGone: string;
  readonly redeemUnknown: string;
  readonly redeemFailed: string;
  readonly redeemDone: string;
  readonly redeemBack: string;
  readonly redeemTitle: string;
}

const en: AppsCopy = {
  loading: 'Loading your applications…',
  failed: 'Your applications could not be loaded.',
  retry: 'Try again',
  none: 'Your applications are being opened',
  noneBody:
    'Your payment is confirmed. Each program you paid for appears here as soon as its application is opened.',
  status: {
    PAID_RESOLVING_REQ: 'CHECKING REQUIREMENTS',
    OPS_REVIEW_REQ: 'COORDINATOR REVIEW',
    COLLECTING_DOCS: 'COLLECTING DOCUMENTS',
    READY_TO_SUBMIT: 'READY TO SUBMIT',
    SUBMITTED: 'SUBMITTED',
    DECISION_RECEIVED: 'DECISION RECEIVED',
    HANDED_OVER: 'HANDED OVER',
  },
  timeline: ['Requirements', 'Documents', 'Ready', 'Submitted', 'Decision', 'Handover'],
  timelineLabel: 'Application progress',
  resolvingBody:
    'We are checking this program’s official requirements for your profile. Your document checklist appears here when that is done.',
  opsReviewBody:
    'A coordinator is reviewing this program’s requirements for your profile. We will message you as soon as your checklist is ready.',
  deadline: (date) => `Application deadline ${date}`,
  docsDue: (date) => `Due ${date}`,
  progress: (done, total) => `${String(done)} of ${String(total)} documents for submission ready`,
  phase: {
    SUBMISSION: 'FOR SUBMISSION',
    POST_ADMISSION: 'AFTER ADMISSION',
    ON_ARRIVAL: 'ON ARRIVAL',
  },
  phaseNote: {
    SUBMISSION: 'These documents go into your application.',
    POST_ADMISSION: 'Needed once the university admits you; you can upload them early.',
    ON_ARRIVAL: 'Bring these when you arrive at the university.',
  },
  optional: 'Optional',
  tag: {
    missing: 'TO UPLOAD',
    revision: 'NEEDS REVISION',
    validated: 'VALIDATED',
    waived: 'WAIVED',
    onArrival: 'IN PERSON',
    uploading: 'UPLOADING',
    checking: 'CHECKING',
    glance: 'COORDINATOR CHECK',
    rejected: 'NOT ACCEPTED',
    pades: 'E-SIGNED PDF',
  },
  upload: 'Upload file',
  replace: 'Upload a new file',
  dropHint: 'or drop it here',
  limits: 'PDF, JPEG or PNG, up to 15 MB',
  cancel: 'Cancel',
  preparing: 'Preparing a secure upload…',
  uploadingPct: (pct) => `Uploading… ${String(pct)}%`,
  confirming: 'Upload finished. Starting the security scan…',
  validating: 'Security scan and checks running…',
  validatingLong: 'Still checking. You can leave this page; we will message you when it is done.',
  validated: 'Accepted for this checklist item.',
  glanceBody: 'A coordinator will look at this document. No new upload is needed.',
  rejectedBody: 'This file was not accepted:',
  rejectedGeneric: 'The file did not pass the checks for this item. Please upload a clear, complete file.',
  revisionBody:
    'The document on file does not meet this program’s rules for this item. Please upload a new file.',
  waivedBody: 'Not needed for your application.',
  tooLarge: 'This file is larger than 15 MB. Please upload a smaller scan or photo.',
  empty: 'This file is empty. Please choose the file again.',
  failedStep: {
    url: 'The upload could not be started.',
    put: 'The file did not reach our secure storage. Check your connection and try again.',
    confirm: 'The upload could not be completed.',
    status: 'We could not read the result of the checks.',
  },
  frozen: 'This application is submitted or locked for submission, so its documents can no longer change.',
  art9Title: 'Health document: your explicit consent first',
  art9Decline: 'Not now',
  art9Declined:
    'Nothing was uploaded. You can give your consent and upload this document whenever you are ready.',
  open: 'Show checklist',
  expand: (name) => `Checklist of ${name}`,
  portal: 'Official application portal',
  sources: 'Official sources',
  stage6Title: 'Submission pack',
  stage6Body:
    'When every document for submission is accepted, your counselor guides you through the university’s own website step by step. You submit the application yourself.',
  essayReview: 'Get AI feedback',
  essayReviewing: 'Reading your draft…',
  essayTitle: 'Feedback on your draft',
  essayTag: 'AI REVIEW · COMMENTS ONLY',
  essayOverall: 'Overall',
  essayComments: 'Comments on your text',
  essayNone: 'No comments on specific passages.',
  essayCategory: {
    CLARITY: 'Clarity',
    STRUCTURE: 'Structure',
    SPECIFICITY: 'Specificity',
    TONE: 'Tone',
    GRAMMAR: 'Grammar',
    RELEVANCE: 'Relevance',
  },
  essayClose: 'Close',
  redeemTitle: 'Upload link',
  redeemWorking: 'Opening your upload link…',
  redeemGone: 'This upload link has expired or was already used. You can upload from your checklist below.',
  redeemUnknown:
    'This upload link does not belong to this account. You can upload from your checklist below.',
  redeemFailed: 'The upload link could not be opened. You can upload from your checklist below.',
  redeemDone: 'Your checklist is open. Choose the document you want to upload.',
  redeemBack: 'Open my checklist',
};

const az: AppsCopy = {
  loading: 'Müraciətlərin yüklənir…',
  failed: 'Müraciətlərini yükləmək mümkün olmadı.',
  retry: 'Yenidən cəhd et',
  none: 'Müraciətlərin açılır',
  noneBody: 'Ödənişin təsdiqləndi. Ödədiyin hər proqram müraciəti açılan kimi burada görünəcək.',
  status: {
    PAID_RESOLVING_REQ: 'TƏLƏBLƏR YOXLANILIR',
    OPS_REVIEW_REQ: 'KOORDİNATOR YOXLAMASI',
    COLLECTING_DOCS: 'SƏNƏDLƏR TOPLANIR',
    READY_TO_SUBMIT: 'TƏQDİMƏ HAZIRDIR',
    SUBMITTED: 'TƏQDİM EDİLDİ',
    DECISION_RECEIVED: 'QƏRAR ALINDI',
    HANDED_OVER: 'TƏHVİL VERİLDİ',
  },
  timeline: ['Tələblər', 'Sənədlər', 'Hazır', 'Təqdim', 'Qərar', 'Təhvil'],
  timelineLabel: 'Müraciətin gedişatı',
  resolvingBody:
    'Bu proqramın rəsmi tələblərini sənin profilinə görə yoxlayırıq. Bitəndə sənəd siyahın burada görünəcək.',
  opsReviewBody:
    'Koordinator bu proqramın tələblərini sənin profilinə görə yoxlayır. Siyahın hazır olan kimi sənə yazacağıq.',
  deadline: (date) => `Müraciətin son tarixi ${date}`,
  docsDue: (date) => `Son tarix ${date}`,
  progress: (done, total) => `Təqdim üçün ${String(total)} sənəddən ${String(done)}-i hazırdır`,
  phase: {
    SUBMISSION: 'TƏQDİM ÜÇÜN',
    POST_ADMISSION: 'QƏBULDAN SONRA',
    ON_ARRIVAL: 'GƏLİŞDƏ',
  },
  phaseNote: {
    SUBMISSION: 'Bu sənədlər müraciətinə daxil olur.',
    POST_ADMISSION: 'Universitet səni qəbul edəndə lazımdır; əvvəlcədən yükləyə bilərsən.',
    ON_ARRIVAL: 'Bunları universitetə gələndə özünlə gətir.',
  },
  optional: 'İstəyə görə',
  tag: {
    missing: 'YÜKLƏNMƏLİ',
    revision: 'DÜZƏLİŞ LAZIMDIR',
    validated: 'QƏBUL EDİLDİ',
    waived: 'TƏLƏB OLUNMUR',
    onArrival: 'ŞƏXSƏN',
    uploading: 'YÜKLƏNİR',
    checking: 'YOXLANILIR',
    glance: 'KOORDİNATOR YOXLAYIR',
    rejected: 'QƏBUL EDİLMƏDİ',
    pades: 'E-İMZALI PDF',
  },
  upload: 'Fayl yüklə',
  replace: 'Yeni fayl yüklə',
  dropHint: 'və ya bura at',
  limits: 'PDF, JPEG və ya PNG, 15 MB-a qədər',
  cancel: 'Ləğv et',
  preparing: 'Təhlükəsiz yükləmə hazırlanır…',
  uploadingPct: (pct) => `Yüklənir… ${String(pct)}%`,
  confirming: 'Yükləmə bitdi. Təhlükəsizlik yoxlaması başlayır…',
  validating: 'Təhlükəsizlik yoxlaması və digər yoxlamalar gedir…',
  validatingLong: 'Hələ yoxlanılır. Səhifədən çıxa bilərsən; bitəndə sənə yazacağıq.',
  validated: 'Bu siyahı bəndi üçün qəbul edildi.',
  glanceBody: 'Bu sənədə koordinator baxacaq. Yenidən yükləmək lazım deyil.',
  rejectedBody: 'Bu fayl qəbul edilmədi:',
  rejectedGeneric: 'Fayl bu bənd üçün yoxlamalardan keçmədi. Zəhmət olmasa aydın və tam fayl yüklə.',
  revisionBody:
    'Yüklədiyin sənəd bu proqramın bu bənd üzrə qaydalarına uyğun deyil. Zəhmət olmasa yeni fayl yüklə.',
  waivedBody: 'Müraciətin üçün lazım deyil.',
  tooLarge: 'Bu fayl 15 MB-dan böyükdür. Zəhmət olmasa daha kiçik skan və ya şəkil yüklə.',
  empty: 'Bu fayl boşdur. Zəhmət olmasa faylı yenidən seç.',
  failedStep: {
    url: 'Yükləməni başlatmaq mümkün olmadı.',
    put: 'Fayl təhlükəsiz yaddaşımıza çatmadı. İnternet bağlantını yoxla və yenidən cəhd et.',
    confirm: 'Yükləməni tamamlamaq mümkün olmadı.',
    status: 'Yoxlamaların nəticəsini oxuya bilmədik.',
  },
  frozen: 'Bu müraciət təqdim edilib və ya təqdim üçün kilidlənib, ona görə sənədləri artıq dəyişə bilməz.',
  art9Title: 'Tibbi sənəd: əvvəlcə sənin açıq razılığın',
  art9Decline: 'İndi yox',
  art9Declined: 'Heç nə yüklənmədi. Hazır olanda razılıq verib bu sənədi yükləyə bilərsən.',
  open: 'Siyahını göstər',
  expand: (name) => `${name} — sənəd siyahısı`,
  portal: 'Rəsmi müraciət portalı',
  sources: 'Rəsmi mənbələr',
  stage6Title: 'Təqdim paketi',
  stage6Body:
    'Təqdim üçün bütün sənədlər qəbul edildikdə məsləhətçin səni universitetin öz saytında addım-addım yönləndirəcək. Müraciəti özün təqdim edirsən.',
  essayReview: 'AI rəyi al',
  essayReviewing: 'Qaralaman oxunur…',
  essayTitle: 'Qaralaman haqqında rəy',
  essayTag: 'AI RƏYİ · YALNIZ QEYDLƏR',
  essayOverall: 'Ümumi',
  essayComments: 'Mətnin üzrə qeydlər',
  essayNone: 'Konkret hissələr üzrə qeyd yoxdur.',
  essayCategory: {
    CLARITY: 'Aydınlıq',
    STRUCTURE: 'Struktur',
    SPECIFICITY: 'Konkretlik',
    TONE: 'Ton',
    GRAMMAR: 'Qrammatika',
    RELEVANCE: 'Uyğunluq',
  },
  essayClose: 'Bağla',
  redeemTitle: 'Yükləmə linki',
  redeemWorking: 'Yükləmə linkin açılır…',
  redeemGone:
    'Bu yükləmə linkinin vaxtı bitib və ya artıq istifadə olunub. Aşağıdakı siyahıdan yükləyə bilərsən.',
  redeemUnknown: 'Bu yükləmə linki bu hesaba aid deyil. Aşağıdakı siyahıdan yükləyə bilərsən.',
  redeemFailed: 'Yükləmə linkini açmaq mümkün olmadı. Aşağıdakı siyahıdan yükləyə bilərsən.',
  redeemDone: 'Siyahın açıqdır. Yükləmək istədiyin sənədi seç.',
  redeemBack: 'Siyahımı aç',
};

const ru: AppsCopy = {
  loading: 'Загружаем твои заявки…',
  failed: 'Не удалось загрузить заявки.',
  retry: 'Попробовать снова',
  none: 'Твои заявки открываются',
  noneBody:
    'Оплата подтверждена. Каждая оплаченная программа появится здесь, как только откроется её заявка.',
  status: {
    PAID_RESOLVING_REQ: 'ПРОВЕРЯЕМ ТРЕБОВАНИЯ',
    OPS_REVIEW_REQ: 'ПРОВЕРКА КООРДИНАТОРОМ',
    COLLECTING_DOCS: 'СБОР ДОКУМЕНТОВ',
    READY_TO_SUBMIT: 'ГОТОВО К ПОДАЧЕ',
    SUBMITTED: 'ПОДАНО',
    DECISION_RECEIVED: 'РЕШЕНИЕ ПОЛУЧЕНО',
    HANDED_OVER: 'ПЕРЕДАНО',
  },
  timeline: ['Требования', 'Документы', 'Готово', 'Подано', 'Решение', 'Передача'],
  timelineLabel: 'Ход заявки',
  resolvingBody:
    'Мы проверяем официальные требования программы для твоего профиля. Чек-лист документов появится здесь, когда проверка закончится.',
  opsReviewBody:
    'Координатор проверяет требования программы для твоего профиля. Мы напишем, как только чек-лист будет готов.',
  deadline: (date) => `Срок подачи ${date}`,
  docsDue: (date) => `До ${date}`,
  progress: (done, total) => `Готово ${String(done)} из ${String(total)} документов для подачи`,
  phase: {
    SUBMISSION: 'ДЛЯ ПОДАЧИ',
    POST_ADMISSION: 'ПОСЛЕ ЗАЧИСЛЕНИЯ',
    ON_ARRIVAL: 'ПО ПРИЕЗДЕ',
  },
  phaseNote: {
    SUBMISSION: 'Эти документы входят в твою заявку.',
    POST_ADMISSION: 'Понадобятся, когда вуз тебя примет; можно загрузить заранее.',
    ON_ARRIVAL: 'Возьми их с собой, когда приедешь в вуз.',
  },
  optional: 'Необязательно',
  tag: {
    missing: 'ЗАГРУЗИТЬ',
    revision: 'НУЖНА ЗАМЕНА',
    validated: 'ПРИНЯТО',
    waived: 'НЕ ТРЕБУЕТСЯ',
    onArrival: 'ЛИЧНО',
    uploading: 'ЗАГРУЗКА',
    checking: 'ПРОВЕРКА',
    glance: 'ПРОВЕРИТ КООРДИНАТОР',
    rejected: 'НЕ ПРИНЯТО',
    pades: 'PDF С ЭЦП',
  },
  upload: 'Загрузить файл',
  replace: 'Загрузить новый файл',
  dropHint: 'или перетащи сюда',
  limits: 'PDF, JPEG или PNG, до 15 МБ',
  cancel: 'Отмена',
  preparing: 'Готовим защищённую загрузку…',
  uploadingPct: (pct) => `Загрузка… ${String(pct)}%`,
  confirming: 'Загрузка завершена. Запускаем проверку безопасности…',
  validating: 'Идёт проверка безопасности и другие проверки…',
  validatingLong: 'Проверка ещё идёт. Можно закрыть страницу — мы напишем, когда она закончится.',
  validated: 'Принято для этого пункта чек-листа.',
  glanceBody: 'Этот документ посмотрит координатор. Загружать заново не нужно.',
  rejectedBody: 'Файл не принят:',
  rejectedGeneric: 'Файл не прошёл проверки для этого пункта. Пожалуйста, загрузи чёткий и полный файл.',
  revisionBody:
    'Загруженный документ не соответствует правилам программы для этого пункта. Пожалуйста, загрузи новый файл.',
  waivedBody: 'Для твоей заявки не нужен.',
  tooLarge: 'Файл больше 15 МБ. Пожалуйста, загрузи скан или фото поменьше.',
  empty: 'Файл пустой. Пожалуйста, выбери его заново.',
  failedStep: {
    url: 'Не удалось начать загрузку.',
    put: 'Файл не дошёл до нашего защищённого хранилища. Проверь подключение и попробуй снова.',
    confirm: 'Не удалось завершить загрузку.',
    status: 'Не удалось получить результат проверок.',
  },
  frozen: 'Заявка подана или заблокирована для подачи, поэтому её документы больше нельзя менять.',
  art9Title: 'Медицинский документ: сначала твоё явное согласие',
  art9Decline: 'Не сейчас',
  art9Declined: 'Ничего не загружено. Ты можешь дать согласие и загрузить документ, когда будешь готов(а).',
  open: 'Показать чек-лист',
  expand: (name) => `Чек-лист: ${name}`,
  portal: 'Официальный портал подачи',
  sources: 'Официальные источники',
  stage6Title: 'Пакет для подачи',
  stage6Body:
    'Когда все документы для подачи будут приняты, твой консультант шаг за шагом проведёт тебя по сайту вуза. Заявку ты подаёшь сам(а).',
  essayReview: 'Получить отзыв ИИ',
  essayReviewing: 'Читаем черновик…',
  essayTitle: 'Отзыв о черновике',
  essayTag: 'ОТЗЫВ ИИ · ТОЛЬКО КОММЕНТАРИИ',
  essayOverall: 'В целом',
  essayComments: 'Комментарии к тексту',
  essayNone: 'Комментариев к конкретным местам нет.',
  essayCategory: {
    CLARITY: 'Ясность',
    STRUCTURE: 'Структура',
    SPECIFICITY: 'Конкретика',
    TONE: 'Тон',
    GRAMMAR: 'Грамматика',
    RELEVANCE: 'Релевантность',
  },
  essayClose: 'Закрыть',
  redeemTitle: 'Ссылка для загрузки',
  redeemWorking: 'Открываем ссылку для загрузки…',
  redeemGone: 'Срок ссылки истёк, или она уже использована. Загрузить можно из чек-листа ниже.',
  redeemUnknown: 'Эта ссылка для загрузки не относится к этому аккаунту. Загрузить можно из чек-листа ниже.',
  redeemFailed: 'Не удалось открыть ссылку для загрузки. Загрузить можно из чек-листа ниже.',
  redeemDone: 'Чек-лист открыт. Выбери документ, который хочешь загрузить.',
  redeemBack: 'Открыть чек-лист',
};

export const APPS_COPY: Readonly<Record<UiLocale, AppsCopy>> = { en, az, ru };

/**
 * Display names of the Wiki requirement codes the registry knows (STUDIO, pending native review). A code without a name here shows its
 * words (`humanize`), never a guess at what it means.
 */
export const REQUIREMENT_NAMES: Readonly<Record<UiLocale, Readonly<Record<string, string>>>> = {
  en: {
    PASSPORT: 'Passport (photo page)',
    PASSPORT_BIO: 'Passport (photo page)',
    PASSPORT_PHOTO: 'Passport-style photo',
    PHOTO: 'Photo',
    STUDENT_PHOTO: 'Student photo',
    CV_RESUME: 'CV',
    MOTIVATION_LETTER: 'Motivation letter',
    SOP: 'Statement of purpose',
    HIGH_SCHOOL_CERT_FINAL: 'School-leaving certificate (attestat)',
    TRANSCRIPT_OF_RECORDS: 'Transcript of records',
    HAGUE_APOSTILLE_ON_ATTESTAT: 'Apostille on the school certificate',
    ELIGIBILITY_STATEMENT: 'Eligibility statement',
    NAWA_RECOGNITION_STATEMENT: 'NAWA recognition statement',
    ONLINE_ENTRANCE_INTERVIEW_PASS: 'Entrance interview result',
    APP_FEE_PROOF_85_PLN: 'Application fee receipt (85 PLN)',
    TUITION_WIRE_RECEIPT: 'Tuition transfer receipt',
    BACHELOR_DIPLOMA_OR_ENROLLMENT: 'Bachelor’s diploma or enrolment letter',
    BACHELOR_TRANSCRIPT: 'Bachelor’s transcript',
    OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT: 'Certified translation of diploma and transcript',
    CGPA_STATEMENT: 'CGPA statement',
    COURSE_DESCRIPTIONS_SYLLABUS: 'Course descriptions (syllabus)',
    RECOMMENDATION_LETTER: 'Recommendation letter',
    GRE_GENERAL: 'GRE General score report',
    ENGLISH_B2_CERTIFICATE: 'English certificate (B2)',
    ENGLISH_CERT_OR_EMI_LETTER: 'English certificate or EMI letter',
    ALL_ORIGINAL_DOCS_AND_VISA: 'All original documents and visa',
    MINOR_PARENTAL_CONSENT_WUT: 'Parental consent (under 18)',
    NFZ_PARENT_CONSENT: 'Parent’s consent for health insurance (NFZ)',
    NAWA_SYRENA_GUARDIAN_DECLARATION: 'Guardian declaration (NAWA SYRENA)',
    OCCUPATIONAL_MEDICAL_EXAM: 'Occupational medical examination',
    MEDICAL_CERTIFICATE: 'Medical certificate',
    VACCINATION_RECORD: 'Vaccination record',
    DISABILITY_CERT: 'Disability certificate',
  },
  az: {
    PASSPORT: 'Pasport (şəkilli səhifə)',
    PASSPORT_BIO: 'Pasport (şəkilli səhifə)',
    PASSPORT_PHOTO: 'Pasport şəkli',
    PHOTO: 'Şəkil',
    STUDENT_PHOTO: 'Tələbə şəkli',
    CV_RESUME: 'CV',
    MOTIVATION_LETTER: 'Motivasiya məktubu',
    SOP: 'Məqsəd bəyanatı',
    HIGH_SCHOOL_CERT_FINAL: 'Orta təhsil attestatı',
    TRANSCRIPT_OF_RECORDS: 'Qiymət çıxarışı',
    HAGUE_APOSTILLE_ON_ATTESTAT: 'Attestata apostil',
    ELIGIBILITY_STATEMENT: 'Uyğunluq arayışı',
    NAWA_RECOGNITION_STATEMENT: 'NAWA tanınma arayışı',
    ONLINE_ENTRANCE_INTERVIEW_PASS: 'Giriş müsahibəsinin nəticəsi',
    APP_FEE_PROOF_85_PLN: 'Müraciət haqqının qəbzi (85 PLN)',
    TUITION_WIRE_RECEIPT: 'Təhsil haqqı köçürməsinin qəbzi',
    BACHELOR_DIPLOMA_OR_ENROLLMENT: 'Bakalavr diplomu və ya təhsil arayışı',
    BACHELOR_TRANSCRIPT: 'Bakalavr qiymət çıxarışı',
    OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT: 'Diplom və çıxarışın təsdiqli tərcüməsi',
    CGPA_STATEMENT: 'Orta bal (CGPA) arayışı',
    COURSE_DESCRIPTIONS_SYLLABUS: 'Fənn təsvirləri (sillabus)',
    RECOMMENDATION_LETTER: 'Tövsiyə məktubu',
    GRE_GENERAL: 'GRE General nəticəsi',
    ENGLISH_B2_CERTIFICATE: 'İngilis dili sertifikatı (B2)',
    ENGLISH_CERT_OR_EMI_LETTER: 'İngilis dili sertifikatı və ya EMI məktubu',
    ALL_ORIGINAL_DOCS_AND_VISA: 'Bütün sənədlərin əsli və viza',
    MINOR_PARENTAL_CONSENT_WUT: 'Valideyn razılığı (18 yaşdan kiçik)',
    NFZ_PARENT_CONSENT: 'Tibbi sığorta üçün valideyn razılığı (NFZ)',
    NAWA_SYRENA_GUARDIAN_DECLARATION: 'Qəyyum bəyannaməsi (NAWA SYRENA)',
    OCCUPATIONAL_MEDICAL_EXAM: 'Peşə tibbi müayinəsi',
    MEDICAL_CERTIFICATE: 'Tibbi arayış',
    VACCINATION_RECORD: 'Peyvənd kartı',
    DISABILITY_CERT: 'Əlillik arayışı',
  },
  ru: {
    PASSPORT: 'Паспорт (страница с фото)',
    PASSPORT_BIO: 'Паспорт (страница с фото)',
    PASSPORT_PHOTO: 'Фото как на паспорт',
    PHOTO: 'Фото',
    STUDENT_PHOTO: 'Фото студента',
    CV_RESUME: 'Резюме (CV)',
    MOTIVATION_LETTER: 'Мотивационное письмо',
    SOP: 'Заявление о целях',
    HIGH_SCHOOL_CERT_FINAL: 'Аттестат о среднем образовании',
    TRANSCRIPT_OF_RECORDS: 'Выписка оценок',
    HAGUE_APOSTILLE_ON_ATTESTAT: 'Апостиль на аттестат',
    ELIGIBILITY_STATEMENT: 'Справка о праве на обучение',
    NAWA_RECOGNITION_STATEMENT: 'Заключение NAWA о признании',
    ONLINE_ENTRANCE_INTERVIEW_PASS: 'Результат вступительного собеседования',
    APP_FEE_PROOF_85_PLN: 'Квитанция о сборе за заявку (85 PLN)',
    TUITION_WIRE_RECEIPT: 'Квитанция об оплате обучения',
    BACHELOR_DIPLOMA_OR_ENROLLMENT: 'Диплом бакалавра или справка об обучении',
    BACHELOR_TRANSCRIPT: 'Выписка оценок бакалавриата',
    OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT: 'Заверенный перевод диплома и выписки',
    CGPA_STATEMENT: 'Справка о среднем балле (CGPA)',
    COURSE_DESCRIPTIONS_SYLLABUS: 'Описание курсов (силлабус)',
    RECOMMENDATION_LETTER: 'Рекомендательное письмо',
    GRE_GENERAL: 'Результат GRE General',
    ENGLISH_B2_CERTIFICATE: 'Сертификат по английскому (B2)',
    ENGLISH_CERT_OR_EMI_LETTER: 'Сертификат по английскому или письмо EMI',
    ALL_ORIGINAL_DOCS_AND_VISA: 'Оригиналы всех документов и виза',
    MINOR_PARENTAL_CONSENT_WUT: 'Согласие родителей (до 18 лет)',
    NFZ_PARENT_CONSENT: 'Согласие родителя на медстраховку (NFZ)',
    NAWA_SYRENA_GUARDIAN_DECLARATION: 'Декларация опекуна (NAWA SYRENA)',
    OCCUPATIONAL_MEDICAL_EXAM: 'Медицинский осмотр (профпригодность)',
    MEDICAL_CERTIFICATE: 'Медицинская справка',
    VACCINATION_RECORD: 'Сертификат о прививках',
    DISABILITY_CERT: 'Справка об инвалидности',
  },
};

/** A code without a name: its words, short ones kept as acronyms (`NAWA_SYRENA_X` -> `NAWA Syrena X`). */
export const humanize = (code: string): string =>
  code
    .split('_')
    .filter((w) => w !== '')
    .map((w) => (w.length <= 4 ? w : `${w.charAt(0)}${w.slice(1).toLowerCase()}`))
    .join(' ');

export const requirementName = (lang: UiLocale, code: string): string =>
  REQUIREMENT_NAMES[lang][code] ?? humanize(code);
