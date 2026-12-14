import type { UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * STUDIO text of the T7 M-B5 surfaces, for the states and slots vault mockup/dashboard.* does not draw (or draws with sample data or a
 * dropped channel): Refer & Earn's ledger and code, the profile form's data notes, the Scenario A preview line, Stage 6 submission, reminders
 * and outcome, the pre-submission program change, the Stage 8 archive, the counselor thread states and the Telegram link. Never regulated
 * text (COPY-U1 `scenario_a.*`, `stage6.pack.confirm_submitted_checkbox`, `msg.portal_mute.*`, `msg.portal_check_mute_btn`,
 * `msg.counselor_ai_disclosure`, `counselor.human_takeover_active_banner` come from `@prometheus/copy`). Every line renders with
 * `data-copy-pending` (web-surfaces release gate); az/ru await native review (marketing). Informal sən / ты, as the portal mockup.
 * Counselor-guided applying: the student submits on the university's own site; no auto-fill or extension wording anywhere.
 * No figure is written here: every amount and date is the server's.
 */
export interface StudioCopy {
  readonly loading: string;
  readonly failed: string;
  readonly retry: string;
  readonly close: string;
  readonly refer: {
    readonly seasonCap: (amount: string) => string;
    readonly codeLabel: string;
    readonly copyCode: string;
    readonly copied: string;
    readonly shareTelegram: string;
    readonly shareNative: string;
    readonly shareText: (code: string) => string;
    readonly noCode: string;
    readonly ledgerTitle: string;
    readonly ledgerEmpty: string;
    readonly status: Readonly<Record<string, string>>;
    readonly vests: (date: string) => string;
    readonly earned: (date: string) => string;
  };
  readonly profile: {
    readonly sub: string;
    readonly fromIntake: string;
    readonly intakeNote: string;
    readonly minorFromDob: string;
    readonly save: string;
    readonly saving: string;
    readonly saved: string;
    readonly nameLatin: string;
  };
  readonly scenarioA: {
    readonly previewNote: string;
  };
  readonly stage: {
    readonly packTitle: string;
    readonly collectingBody: string;
    readonly readyBody: string;
    readonly lockWarning: string;
    readonly openPack: string;
    readonly opening: string;
    readonly freshLinks: string;
    readonly packLinksNote: string;
    readonly download: string;
    readonly noLink: string;
    readonly portalLink: string;
    readonly portalMissing: string;
    readonly guided: string;
    readonly refLabel: string;
    readonly refHint: string;
    readonly markSubmitted: string;
    readonly marking: string;
    readonly confirmFirst: string;
    readonly submittedTitle: (date: string) => string;
    readonly remindersOn: string;
    readonly remindersOff: string;
    readonly remindersOnAgain: string;
    readonly outcomeTitle: string;
    readonly outcomeNote: string;
    readonly outcome: Readonly<Record<'ACCEPTED' | 'REJECTED' | 'WAITLISTED' | 'WITHDRAWN', string>>;
    readonly outcomeConfirm: (label: string) => string;
    readonly outcomeYes: string;
    readonly outcomeNo: string;
    readonly decided: (label: string) => string;
    readonly correctionTitle: string;
    readonly correctionBody: string;
    readonly correctionDocument: string;
    readonly correctionReason: string;
    readonly correctionAsk: string;
    readonly correctionOpen: (name: string, date: string) => string;
    readonly correctionDecline: string;
    readonly correctionState: Readonly<Record<string, string>>;
    readonly flag: Readonly<
      Record<
        | 'ILLEGIBLE'
        | 'EXPIRED'
        | 'WRONG_DOCUMENT'
        | 'TRANSLATION_REQUIRED'
        | 'CERTIFICATION_REQUIRED'
        | 'OTHER',
        string
      >
    >;
    readonly choose: string;
  };
  readonly swap: {
    readonly button: string;
    readonly title: string;
    readonly kicker: string;
    readonly body: string;
    readonly rules: string;
    readonly none: string;
    readonly pick: string;
    readonly confirm: string;
    readonly working: string;
    readonly done: string;
    readonly credit: (amount: string) => string;
    readonly payTitle: (amount: string) => string;
    readonly payBody: string;
    readonly quoting: string;
    readonly paid: string;
  };
  readonly handover: {
    readonly title: string;
    readonly body: string;
    readonly prepare: string;
    readonly preparing: string;
    readonly ready: (entries: number) => string;
    readonly download: string;
    readonly expires: (seconds: number) => string;
    readonly expired: string;
  };
  readonly counselor: {
    readonly sending: string;
    readonly tooLong: string;
    readonly takeover: string;
    readonly humanDesc: string;
    readonly humanBtn: string;
    readonly helpful: string;
    readonly report: string;
    readonly you: string;
    readonly assistant: string;
    /** H-6: the label of a model-written message (next to the COPY-U1 disclosure at the top). */
    readonly aiTag: string;
    /** H-6: the label of a human team member's message. */
    readonly staffTag: string;
    /** H-6: the heading of the official records an answer was grounded on. */
    readonly sources: string;
    /** M-35: the empty state's promise, true to what is drawn. */
    readonly emptySub: string;
  };
  readonly telegram: {
    readonly title: string;
    readonly desc: string;
    readonly connect: string;
    readonly minting: string;
    readonly modalTitle: string;
    readonly modalBody: string;
    readonly open: string;
    readonly copy: string;
    readonly copied: string;
    readonly expiresIn: (time: string) => string;
    readonly expired: string;
    readonly newLink: string;
    readonly failed: string;
  };
}

const en: StudioCopy = {
  loading: 'Loading…',
  failed: 'This could not be loaded.',
  retry: 'Try again',
  close: 'Close',
  refer: {
    seasonCap: (amount) => `${amount} / season`,
    codeLabel: 'Your invite code',
    copyCode: 'Copy code',
    copied: 'Copied',
    shareTelegram: 'Share on Telegram',
    shareNative: 'Share…',
    shareText: (code) => `I am applying to European universities with Prometheus. Use my code ${code}:`,
    noCode: 'Your invite code appears here once your account has one.',
    ledgerTitle: 'Credit ledger',
    ledgerEmpty:
      'No referral credit yet. When a friend completes their first paid application, it shows here.',
    status: {
      PENDING_VEST: 'PENDING',
      AVAILABLE: 'AVAILABLE',
      RESERVED: 'IN USE',
      CONSUMED: 'USED',
      EXPIRED: 'EXPIRED',
    },
    vests: (date) => `Unlocks ${date}`,
    earned: (date) => `Earned ${date}`,
  },
  profile: {
    sub: 'Your name as it appears on your documents. Your academic answers come from your Stage 1 call.',
    fromIntake: 'From your Stage 1 call',
    intakeNote:
      'Your degree, schooling, grades, English score and budget were recorded in your Stage 1 call. To change them, ask your counselor.',
    minorFromDob: 'Set from your date of birth.',
    save: 'Save changes',
    saving: 'Saving…',
    saved: '✓ Saved',
    nameLatin: 'Latin letters, as in your passport.',
  },
  scenarioA: {
    previewNote:
      'These options open on a program’s card only if its deep verification finds a mandatory rule you do not meet. Nothing is chosen here.',
  },
  stage: {
    packTitle: 'Submission pack',
    collectingBody:
      'When every document for submission is validated, your pack opens here: your files ready to upload and the university’s official portal.',
    readyBody:
      'Every document for submission is validated. Your counselor guides you; you submit on the university’s own portal yourself.',
    lockWarning:
      'Opening your pack locks this program: after that you can no longer change it to another program.',
    openPack: 'Open my submission pack',
    opening: 'Opening your pack…',
    freshLinks: 'Get fresh download links',
    packLinksNote: 'Download links work for 5 minutes. Open the pack again for new ones.',
    download: 'Download',
    noLink: 'Not available right now',
    portalLink: 'Open the university’s official portal',
    portalMissing: 'Your counselor will send you the official portal address.',
    guided:
      'You submit the application on the university’s site yourself. Your counselor is here if you get stuck.',
    refLabel: 'Application reference (optional)',
    refHint: 'If the portal gave you a reference number, enter it here.',
    markSubmitted: 'Mark as submitted',
    marking: 'Saving…',
    confirmFirst: 'Tick the confirmation first.',
    submittedTitle: (date) => `Submitted on ${date}`,
    remindersOn: 'We will check in with you about this university’s answer.',
    remindersOff: 'Check-ins for this university are off.',
    remindersOnAgain: 'Turn check-ins back on',
    outcomeTitle: 'Got an answer from the university?',
    outcomeNote: 'The first answer you report is kept.',
    outcome: {
      ACCEPTED: 'Accepted',
      REJECTED: 'Not accepted',
      WAITLISTED: 'Waitlisted',
      WITHDRAWN: 'I withdrew',
    },
    outcomeConfirm: (label) => `Report “${label}”? This cannot be changed later.`,
    outcomeYes: 'Yes, report it',
    outcomeNo: 'Cancel',
    decided: (label) => `Decision reported: ${label}`,
    correctionTitle: 'Need to send a corrected document?',
    correctionBody:
      'If the university asks for a corrected file after you submitted, open a correction for that document and upload the new file in its row.',
    correctionDocument: 'Document',
    correctionReason: 'Reason',
    correctionAsk: 'Open a correction',
    correctionOpen: (name, date) =>
      `${name}: correction open until ${date}. Upload the new file in its row above.`,
    correctionDecline: 'I no longer need it',
    correctionState: {
      VERIFIED: 'Corrected file validated',
      DECLINED: 'Closed by you',
      EXPIRED: 'Expired',
      CLOSED: 'Closed',
    },
    flag: {
      ILLEGIBLE: 'Hard to read',
      EXPIRED: 'Expired',
      WRONG_DOCUMENT: 'Wrong document',
      TRANSLATION_REQUIRED: 'Translation needed',
      CERTIFICATION_REQUIRED: 'Certification needed',
      OTHER: 'Other reason',
    },
    choose: 'Choose…',
  },
  swap: {
    button: 'Change program',
    title: 'Change this program',
    kicker: 'BEFORE SUBMISSION',
    body: 'Choose another program from your matches. Your documents stay in your vault; the new program gets its own checklist.',
    rules:
      'Same or lower tier: no charge, and any difference comes back as swap credit. Higher tier: you are asked to pay only the difference before anything changes.',
    none: 'None of your other matches can take this place right now.',
    pick: 'Choose a program first.',
    confirm: 'Change program',
    working: 'Changing…',
    done: 'Program changed. Its requirements are being checked now.',
    credit: (amount) => `Swap credit added to your account: ${amount}`,
    payTitle: (amount) => `This program costs ${amount} more`,
    payBody: 'Pay the difference to complete the change. Until it is paid, nothing changes.',
    quoting: 'Pricing the difference…',
    paid: 'Difference paid. Your program is being changed.',
  },
  handover: {
    title: 'Your document archive (ZIP)',
    body: 'One ZIP with your validated documents, requirement summaries and receipts, ready for your own records.',
    prepare: 'Prepare my ZIP',
    preparing: 'Preparing your archive…',
    ready: (entries) => `Your archive is ready (${String(entries)} files).`,
    download: 'Download ZIP',
    expires: (seconds) =>
      `The download link works for ${String(Math.max(0, Math.ceil(seconds / 60)))} more min.`,
    expired: 'The link has expired. Prepare a new one.',
  },
  counselor: {
    sending: 'Thinking…',
    tooLong: 'Keep your question under 1,000 characters.',
    takeover: 'Your question went to the team member now chatting with you.',
    humanDesc: 'A Baku admissions specialist can take this further in Telegram.',
    humanBtn: 'Continue in Telegram ↗',
    helpful: 'Helpful answer',
    report: 'Report an issue with this answer',
    you: 'You',
    assistant: 'Counselor',
    aiTag: 'AI answer',
    staffTag: 'Prometheus team (a person)',
    sources: 'Based on these official records',
    emptySub:
      'Ask about your programmes. When an answer is based on official records, they are listed under it.',
  },
  telegram: {
    title: 'Telegram',
    desc: 'Connect @PrometheusEduBot for deadline check-ins and to continue with your counselor in Telegram.',
    connect: 'Connect Telegram',
    minting: 'Creating your link…',
    modalTitle: 'Connect Telegram',
    modalBody: 'Open this link on the phone or computer where you use Telegram, then tap Start in the bot.',
    open: 'Open Telegram ↗',
    copy: 'Copy link',
    copied: 'Copied',
    expiresIn: (time) => `Works for ${time}`,
    expired: 'This link has expired.',
    newLink: 'Create a new link',
    failed: 'The link could not be created.',
  },
};

const az: StudioCopy = {
  loading: 'Yüklənir…',
  failed: 'Bunu yükləmək alınmadı.',
  retry: 'Yenidən cəhd et',
  close: 'Bağla',
  refer: {
    seasonCap: (amount) => `${amount} / mövsüm`,
    codeLabel: 'Dəvət kodun',
    copyCode: 'Kodu kopyala',
    copied: 'Kopyalandı',
    shareTelegram: 'Telegram-da paylaş',
    shareNative: 'Paylaş…',
    shareText: (code) =>
      `Avropa universitetlərinə Prometheus ilə müraciət edirəm. Kodumdan istifadə et: ${code}`,
    noCode: 'Hesabında dəvət kodu yarananda burada görünəcək.',
    ledgerTitle: 'Kredit balansı',
    ledgerEmpty: 'Hələ dəvət krediti yoxdur. Dostun ilk ödənişli müraciətini tamamlayanda burada görünəcək.',
    status: {
      PENDING_VEST: 'GÖZLƏMƏDƏ',
      AVAILABLE: 'MÖVCUD',
      RESERVED: 'İSTİFADƏDƏ',
      CONSUMED: 'İSTİFADƏ OLUNUB',
      EXPIRED: 'MÜDDƏTİ BİTİB',
    },
    vests: (date) => `${date} aktivləşir`,
    earned: (date) => `${date} qazanılıb`,
  },
  profile: {
    sub: 'Adın sənədlərindəki kimi. Akademik cavabların Mərhələ 1 zəngindən gəlir.',
    fromIntake: 'Mərhələ 1 zəngindən',
    intakeNote:
      'Dərəcə, məktəb təhsili, ballar, ingilis dili balı və büdcə Mərhələ 1 zəngində qeyd olunub. Dəyişmək üçün məsləhətçindən soruş.',
    minorFromDob: 'Doğum tarixinə görə təyin olunur.',
    save: 'Dəyişiklikləri saxla',
    saving: 'Saxlanılır…',
    saved: '✓ Saxlandı',
    nameLatin: 'Pasportdakı kimi latın hərfləri ilə.',
  },
  scenarioA: {
    previewNote:
      'Bu seçimlər yalnız proqramın dərin yoxlaması ödəmədiyin məcburi qayda tapsa, həmin proqramın kartında açılır. Burada heç nə seçilmir.',
  },
  stage: {
    packTitle: 'Müraciət paketi',
    collectingBody:
      'Müraciət üçün bütün sənədlər təsdiqlənəndə paketin burada açılır: yükləməyə hazır faylların və universitetin rəsmi portalı.',
    readyBody:
      'Müraciət üçün bütün sənədlər təsdiqlənib. Məsləhətçin sənə yol göstərir; müraciəti universitetin öz portalında özün göndərirsən.',
    lockWarning:
      'Paketi açmaq bu proqramı kilidləyir: bundan sonra onu başqa proqramla əvəz edə bilməyəcəksən.',
    openPack: 'Müraciət paketimi aç',
    opening: 'Paket açılır…',
    freshLinks: 'Yeni yükləmə linkləri al',
    packLinksNote: 'Yükləmə linkləri 5 dəqiqə işləyir. Yeniləri üçün paketi yenidən aç.',
    download: 'Yüklə',
    noLink: 'Hazırda mövcud deyil',
    portalLink: 'Universitetin rəsmi portalını aç',
    portalMissing: 'Rəsmi portal ünvanını məsləhətçin göndərəcək.',
    guided: 'Müraciəti universitetin saytında özün göndərirsən. Çətinlik olsa, məsləhətçin yanındadır.',
    refLabel: 'Müraciət nömrəsi (istəyə bağlı)',
    refHint: 'Portal sənə nömrə veribsə, onu bura yaz.',
    markSubmitted: 'Göndərildi kimi qeyd et',
    marking: 'Saxlanılır…',
    confirmFirst: 'Əvvəlcə təsdiqi işarələ.',
    submittedTitle: (date) => `${date} göndərilib`,
    remindersOn: 'Bu universitetin cavabı ilə bağlı səninlə əlaqə saxlayacağıq.',
    remindersOff: 'Bu universitet üzrə xatırlatmalar söndürülüb.',
    remindersOnAgain: 'Xatırlatmaları yenidən aç',
    outcomeTitle: 'Universitetdən cavab gəldi?',
    outcomeNote: 'Bildirdiyin ilk cavab saxlanılır.',
    outcome: {
      ACCEPTED: 'Qəbul olundum',
      REJECTED: 'Qəbul olunmadım',
      WAITLISTED: 'Gözləmə siyahısındayam',
      WITHDRAWN: 'Müraciəti geri götürdüm',
    },
    outcomeConfirm: (label) => `“${label}” bildirilsin? Sonra dəyişmək olmayacaq.`,
    outcomeYes: 'Bəli, bildir',
    outcomeNo: 'Ləğv et',
    decided: (label) => `Bildirilən qərar: ${label}`,
    correctionTitle: 'Düzəldilmiş sənəd göndərmək lazımdır?',
    correctionBody:
      'Göndərdikdən sonra universitet düzəldilmiş fayl istəsə, həmin sənəd üçün düzəliş aç və yeni faylı onun sətrində yüklə.',
    correctionDocument: 'Sənəd',
    correctionReason: 'Səbəb',
    correctionAsk: 'Düzəliş aç',
    correctionOpen: (name, date) =>
      `${name}: düzəliş ${date} tarixinədək açıqdır. Yeni faylı yuxarıdakı sətrində yüklə.`,
    correctionDecline: 'Artıq lazım deyil',
    correctionState: {
      VERIFIED: 'Düzəldilmiş fayl təsdiqləndi',
      DECLINED: 'Sən bağladın',
      EXPIRED: 'Müddəti bitib',
      CLOSED: 'Bağlanıb',
    },
    flag: {
      ILLEGIBLE: 'Oxunmur',
      EXPIRED: 'Müddəti bitib',
      WRONG_DOCUMENT: 'Səhv sənəd',
      TRANSLATION_REQUIRED: 'Tərcümə lazımdır',
      CERTIFICATION_REQUIRED: 'Təsdiq lazımdır',
      OTHER: 'Başqa səbəb',
    },
    choose: 'Seç…',
  },
  swap: {
    button: 'Proqramı dəyiş',
    title: 'Bu proqramı dəyiş',
    kicker: 'GÖNDƏRİŞDƏN ƏVVƏL',
    body: 'Uyğunluqlarından başqa proqram seç. Sənədlərin seyfində qalır; yeni proqramın öz siyahısı olur.',
    rules:
      'Eyni və ya aşağı tarif: ödəniş yoxdur, fərq dəyişdirmə krediti kimi qaytarılır. Yuxarı tarif: heç nə dəyişməmiş yalnız fərqi ödəməyin xahiş olunur.',
    none: 'Hazırda digər uyğunluqlarından heç biri bu yeri tuta bilmir.',
    pick: 'Əvvəlcə proqram seç.',
    confirm: 'Proqramı dəyiş',
    working: 'Dəyişdirilir…',
    done: 'Proqram dəyişdirildi. Onun tələbləri indi yoxlanılır.',
    credit: (amount) => `Hesabına dəyişdirmə krediti əlavə olundu: ${amount}`,
    payTitle: (amount) => `Bu proqram ${amount} bahadır`,
    payBody: 'Dəyişikliyi tamamlamaq üçün fərqi ödə. Ödənilənədək heç nə dəyişmir.',
    quoting: 'Fərq hesablanır…',
    paid: 'Fərq ödənildi. Proqramın dəyişdirilir.',
  },
  handover: {
    title: 'Sənəd arxivin (ZIP)',
    body: 'Təsdiqlənmiş sənədlərin, tələb xülasələri və qəbzlər bir ZIP-də, öz qeydlərin üçün.',
    prepare: 'ZIP-i hazırla',
    preparing: 'Arxiv hazırlanır…',
    ready: (entries) => `Arxivin hazırdır (${String(entries)} fayl).`,
    download: 'ZIP-i yüklə',
    expires: (seconds) => `Yükləmə linki daha ${String(Math.max(0, Math.ceil(seconds / 60)))} dəq işləyir.`,
    expired: 'Linkin müddəti bitib. Yenisini hazırla.',
  },
  counselor: {
    sending: 'Düşünür…',
    tooLong: 'Sualın 1000 simvoldan qısa olsun.',
    takeover: 'Sualın hazırda səninlə yazışan komanda üzvünə getdi.',
    humanDesc: 'Bakıdakı qəbul mütəxəssisi bunu Telegram-da davam etdirə bilər.',
    humanBtn: 'Telegram-da davam et ↗',
    helpful: 'Faydalı cavab',
    report: 'Bu cavabla bağlı problem bildir',
    you: 'Sən',
    assistant: 'Məsləhətçi',
    aiTag: 'Süni intellekt cavabı',
    staffTag: 'Prometheus komandası (insan)',
    sources: 'Bu rəsmi qeydlərə əsaslanır',
    emptySub:
      'Proqramların barədə soruş. Cavab rəsmi qeydlərə əsaslananda, onlar cavabın altında göstərilir.',
  },
  telegram: {
    title: 'Telegram',
    desc: 'Son tarix xatırlatmaları və məsləhətçinlə Telegram-da davam etmək üçün @PrometheusEduBot-u qoş.',
    connect: 'Telegram-ı qoş',
    minting: 'Link yaradılır…',
    modalTitle: 'Telegram-ı qoş',
    modalBody: 'Bu linki Telegram işlətdiyin telefonda və ya kompüterdə aç, sonra botda Start düyməsinə bas.',
    open: 'Telegram-ı aç ↗',
    copy: 'Linki kopyala',
    copied: 'Kopyalandı',
    expiresIn: (time) => `${time} ərzində işləyir`,
    expired: 'Bu linkin müddəti bitib.',
    newLink: 'Yeni link yarat',
    failed: 'Linki yaratmaq alınmadı.',
  },
};

const ru: StudioCopy = {
  loading: 'Загрузка…',
  failed: 'Не удалось загрузить.',
  retry: 'Попробовать снова',
  close: 'Закрыть',
  refer: {
    seasonCap: (amount) => `${amount} / сезон`,
    codeLabel: 'Твой код приглашения',
    copyCode: 'Копировать код',
    copied: 'Скопировано',
    shareTelegram: 'Поделиться в Telegram',
    shareNative: 'Поделиться…',
    shareText: (code) => `Поступаю в европейские вузы с Prometheus. Мой код: ${code}`,
    noCode: 'Код приглашения появится здесь, когда он будет у твоего аккаунта.',
    ledgerTitle: 'История бонусов',
    ledgerEmpty: 'Бонусов пока нет. Когда друг оплатит первую заявку, бонус появится здесь.',
    status: {
      PENDING_VEST: 'В ОЖИДАНИИ',
      AVAILABLE: 'ДОСТУПНО',
      RESERVED: 'ИСПОЛЬЗУЕТСЯ',
      CONSUMED: 'ИСПОЛЬЗОВАНО',
      EXPIRED: 'ИСТЁК',
    },
    vests: (date) => `Откроется ${date}`,
    earned: (date) => `Получено ${date}`,
  },
  profile: {
    sub: 'Имя как в документах. Академические ответы взяты из звонка Этапа 1.',
    fromIntake: 'Из звонка Этапа 1',
    intakeNote:
      'Степень, школа, баллы, уровень английского и бюджет записаны в звонке Этапа 1. Чтобы изменить их, спроси консультанта.',
    minorFromDob: 'Определяется по дате рождения.',
    save: 'Сохранить изменения',
    saving: 'Сохраняем…',
    saved: '✓ Сохранено',
    nameLatin: 'Латиницей, как в паспорте.',
  },
  scenarioA: {
    previewNote:
      'Эти варианты открываются в карточке программы, только если глубокая проверка найдёт обязательное правило, которому ты не соответствуешь. Здесь ничего не выбирается.',
  },
  stage: {
    packTitle: 'Пакет для подачи',
    collectingBody:
      'Когда все документы для подачи будут проверены, здесь откроется пакет: файлы, готовые к загрузке, и официальный портал вуза.',
    readyBody:
      'Все документы для подачи проверены. Консультант подскажет; заявку на официальном портале вуза ты подаёшь сам.',
    lockWarning: 'Открытие пакета закрепляет эту программу: после этого заменить её на другую будет нельзя.',
    openPack: 'Открыть пакет для подачи',
    opening: 'Открываем пакет…',
    freshLinks: 'Получить новые ссылки',
    packLinksNote: 'Ссылки на скачивание работают 5 минут. Открой пакет снова, чтобы получить новые.',
    download: 'Скачать',
    noLink: 'Сейчас недоступно',
    portalLink: 'Открыть официальный портал вуза',
    portalMissing: 'Адрес официального портала пришлёт консультант.',
    guided: 'Заявку на сайте вуза ты подаёшь сам. Если что-то не получается, консультант рядом.',
    refLabel: 'Номер заявки (необязательно)',
    refHint: 'Если портал выдал номер заявки, впиши его сюда.',
    markSubmitted: 'Отметить как поданную',
    marking: 'Сохраняем…',
    confirmFirst: 'Сначала отметь подтверждение.',
    submittedTitle: (date) => `Подано ${date}`,
    remindersOn: 'Мы напомним тебе проверить ответ этого вуза.',
    remindersOff: 'Напоминания по этому вузу выключены.',
    remindersOnAgain: 'Включить напоминания снова',
    outcomeTitle: 'Вуз ответил?',
    outcomeNote: 'Сохраняется первый ответ, который ты сообщишь.',
    outcome: {
      ACCEPTED: 'Меня приняли',
      REJECTED: 'Не приняли',
      WAITLISTED: 'Я в листе ожидания',
      WITHDRAWN: 'Я отозвал(а) заявку',
    },
    outcomeConfirm: (label) => `Сообщить «${label}»? Изменить это потом нельзя.`,
    outcomeYes: 'Да, сообщить',
    outcomeNo: 'Отмена',
    decided: (label) => `Сообщённое решение: ${label}`,
    correctionTitle: 'Нужно отправить исправленный документ?',
    correctionBody:
      'Если после подачи вуз просит исправленный файл, открой исправление для этого документа и загрузи новый файл в его строке.',
    correctionDocument: 'Документ',
    correctionReason: 'Причина',
    correctionAsk: 'Открыть исправление',
    correctionOpen: (name, date) =>
      `${name}: исправление открыто до ${date}. Загрузи новый файл в его строке выше.`,
    correctionDecline: 'Больше не нужно',
    correctionState: {
      VERIFIED: 'Исправленный файл проверен',
      DECLINED: 'Закрыто тобой',
      EXPIRED: 'Срок истёк',
      CLOSED: 'Закрыто',
    },
    flag: {
      ILLEGIBLE: 'Плохо читается',
      EXPIRED: 'Срок истёк',
      WRONG_DOCUMENT: 'Не тот документ',
      TRANSLATION_REQUIRED: 'Нужен перевод',
      CERTIFICATION_REQUIRED: 'Нужно заверение',
      OTHER: 'Другая причина',
    },
    choose: 'Выбери…',
  },
  swap: {
    button: 'Сменить программу',
    title: 'Сменить эту программу',
    kicker: 'ДО ПОДАЧИ',
    body: 'Выбери другую программу из своих вариантов. Документы остаются в хранилище; у новой программы будет свой список.',
    rules:
      'Тот же или более низкий тариф: без оплаты, разница вернётся кредитом на замену. Более высокий тариф: до любых изменений нужно оплатить только разницу.',
    none: 'Сейчас ни один другой вариант не может занять это место.',
    pick: 'Сначала выбери программу.',
    confirm: 'Сменить программу',
    working: 'Меняем…',
    done: 'Программа изменена. Сейчас проверяются её требования.',
    credit: (amount) => `На твой счёт добавлен кредит на замену: ${amount}`,
    payTitle: (amount) => `Эта программа дороже на ${amount}`,
    payBody: 'Оплати разницу, чтобы завершить замену. Пока она не оплачена, ничего не меняется.',
    quoting: 'Считаем разницу…',
    paid: 'Разница оплачена. Программа меняется.',
  },
  handover: {
    title: 'Архив документов (ZIP)',
    body: 'Один ZIP с проверенными документами, сводками требований и квитанциями — для твоего архива.',
    prepare: 'Подготовить ZIP',
    preparing: 'Готовим архив…',
    ready: (entries) => `Архив готов (файлов: ${String(entries)}).`,
    download: 'Скачать ZIP',
    expires: (seconds) => `Ссылка работает ещё ${String(Math.max(0, Math.ceil(seconds / 60)))} мин.`,
    expired: 'Срок ссылки истёк. Подготовь новую.',
  },
  counselor: {
    sending: 'Думаю…',
    tooLong: 'Вопрос должен быть короче 1000 символов.',
    takeover: 'Твой вопрос передан сотруднику, который сейчас ведёт чат.',
    humanDesc: 'Специалист по поступлению в Баку продолжит с тобой в Telegram.',
    humanBtn: 'Продолжить в Telegram ↗',
    helpful: 'Полезный ответ',
    report: 'Сообщить о проблеме с ответом',
    you: 'Ты',
    assistant: 'Консультант',
    aiTag: 'Ответ ИИ',
    staffTag: 'Команда Prometheus (человек)',
    sources: 'Основано на этих официальных данных',
    emptySub: 'Спрашивай о своих программах. Если ответ основан на официальных данных, они указаны под ним.',
  },
  telegram: {
    title: 'Telegram',
    desc: 'Подключи @PrometheusEduBot, чтобы получать напоминания о дедлайнах и продолжать с консультантом в Telegram.',
    connect: 'Подключить Telegram',
    minting: 'Создаём ссылку…',
    modalTitle: 'Подключить Telegram',
    modalBody: 'Открой ссылку на телефоне или компьютере, где у тебя Telegram, и нажми Start в боте.',
    open: 'Открыть Telegram ↗',
    copy: 'Копировать ссылку',
    copied: 'Скопировано',
    expiresIn: (time) => `Работает ещё ${time}`,
    expired: 'Срок ссылки истёк.',
    newLink: 'Создать новую ссылку',
    failed: 'Не удалось создать ссылку.',
  },
};

export const STUDIO_COPY: Readonly<Record<UiLocale, StudioCopy>> = { en, az, ru };
