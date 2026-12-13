// Founder decision 2026-12-14 "landing copy for dropped scope (Co-Pilot → counselor-guided applying)": the browser Co-Pilot, portal
// autofill and WhatsApp were permanently dropped (FD-2026-11-25B); every landing slot that described them now describes the real
// capability instead: the AI counselor (T6, grounded, in the app and on Telegram) walks the student through each university's own
// application website (what to enter in which field, which file goes where, what to check) and the Stage 6 guided submission pack
// (files + copyable answers); the student signs in and submits THEMSELVES. Nothing here claims autofill, logging in, or handling
// passwords ("we never ask for your portal passwords" stays true and stays). The design is untouched: same slots, same sizes.
//
// mockup/copy.ts stays the mockup's text byte for byte (its vault parity test still holds); this table is laid over it by
// mockup/content.ts. Studio drafts in en/az/ru, sized to the original slots, FLAGGED for marketing and native review (hand-back).
import type { UiLocale } from '@prometheus/ui-tokens/locale';

export interface FounderLine {
  /** The slot, as `copy.*` (MOCKUP_COPY), `heroChat.*` (HERO_CHAT_FLOWS) or `demo.*` (STEP_DEMO_COPY), array indexes as numbers. */
  readonly path: string;
  readonly text: Readonly<Record<UiLocale, string>>;
}

export const FOUNDER_LINES: readonly FounderLine[] = [
  {
    path: 'copy.dual.states.ready.pill3',
    text: { en: 'Guided apply', az: 'Məsləhətçi ilə', ru: 'С консультантом' },
  },
  {
    path: 'copy.dual.states.ready.c3',
    text: {
      en: 'Counselor guides each portal field',
      az: 'Məsləhətçi hər portal xanasını izah edir',
      ru: 'Консультант подскажет каждое поле',
    },
  },
  {
    path: 'copy.how.s4Title',
    text: { en: 'Guided application', az: 'Addım-addım müraciət', ru: 'Подача с консультантом' },
  },
  {
    path: 'copy.how.s4Desc',
    text: {
      en: 'Your counselor shows what goes in each field. You enter it and click Submit.',
      az: 'Məsləhətçin hər xanaya nə yazılacağını göstərir. Sən yazır, “Göndər”i basırsan.',
      ru: 'Консультант подсказывает, что вписать в поля. Ты вводишь и жмёшь «Отправить».',
    },
  },
  {
    path: 'copy.how.details.0.bullets.2',
    text: {
      en: 'Shows a clear profile summary right after the call, easy to share with your parents',
      az: 'Zəngdən sonra valideynlərinlə paylaşa biləcəyin aydın profil xülasəsi göstərir',
      ru: 'Сразу после звонка показывает понятную сводку профиля — удобно показать родителям',
    },
  },
  {
    path: 'copy.how.details.3.kicker',
    text: {
      en: '04 / 04 · GUIDED APPLICATION',
      az: '04 / 04 · ADDIM-ADDIM MÜRACİƏT',
      ru: '04 / 04 · ПОДАЧА С ПОДСКАЗКАМИ',
    },
  },
  {
    path: 'copy.how.details.3.badge',
    text: { en: 'You Click Submit', az: '«Göndər»i Sən Basırsan', ru: 'Отправляешь сам' },
  },
  {
    path: 'copy.how.details.3.lead',
    text: {
      en: 'Agencies take your applications out of your hands. Your counselor walks you through each official portal — what to enter, which file goes where.',
      az: 'Agentliklər müraciəti özündə saxlayır. Məsləhətçin portalda yanında işləyir — nə yazmalı, hansı fayl hara, son klik tam səndə.',
      ru: 'Агентства забирают подачу себе. Консультант ведёт тебя по каждому официальному порталу — что вписать и какой файл куда.',
    },
  },
  {
    path: 'copy.how.details.3.bullets.0',
    text: {
      en: 'Field-by-field guidance for Uni-Assist, Universitaly, and direct portals',
      az: 'Uni-Assist, Universitaly və birbaşa portallar üçün xana-xana təlimat',
      ru: 'Подсказки по каждому полю Uni-Assist, Universitaly и прямых порталов',
    },
  },
  {
    path: 'copy.how.details.3.bullets.1',
    text: {
      en: 'A ready pack of files and copyable answers for every form',
      az: 'Hər forma üçün hazır fayl paketi və kopyalanan cavablar',
      ru: 'Готовый пакет файлов и ответы для копирования в каждую форму',
    },
  },
  {
    path: 'copy.how.details.3.bullets.2',
    text: {
      en: 'You click Submit yourself; ask your counselor anything 24/7 in the app or on Telegram',
      az: '«Göndər»i özün basırsan; suallarını 24/7 tətbiqdə və ya Telegram-da məsləhətçinə ver',
      ru: '«Отправить» жмёшь сам; вопросы консультанту — 24/7 в приложении или в Telegram',
    },
  },
  {
    path: 'copy.control.c2Desc',
    text: {
      en: 'We never ask for portal logins; you apply under your own email.',
      az: 'Portal şifrələrini istəmirik — müraciət sənin öz e-poçtunla edilir.',
      ru: 'Пароли не просим — все заявки подаются с твоего личного email.',
    },
  },
  {
    path: 'copy.proof.q4',
    text: {
      en: '“The counselor walked me through the whole German portal. I filled and sent it myself.”',
      az: '“Məsləhətçi bütün Almaniya portalını addım-addım izah etdi. Hər xananı özüm doldurdum.”',
      ru: '«Консультант провёл меня по всему немецкому порталу. Заполнил и отправил я сам».',
    },
  },
  {
    path: 'copy.proof.q6',
    text: {
      en: '“Asked my counselor at midnight which file goes where. No chasing an agent for updates.”',
      az: '“Gecə yarısı məsləhətçidən hansı faylın hara getdiyini soruşdum. Agentdən xəbər gözləmədim.”',
      ru: '«Ночью спросил консультанта, какой файл куда. Не пришлось ждать ответов от агента».',
    },
  },
  {
    path: 'copy.pricing.c1B3',
    text: {
      en: 'Guided portal help + free uni swap',
      az: 'Portal bələdçiliyi + pulsuz dəyişmə',
      ru: 'Помощь с порталом + бесплатная замена',
    },
  },
  {
    path: 'copy.pricing.c2B2',
    text: {
      en: 'One secure pay link to share with your parent',
      az: 'Valideynə göndərə biləcəyin təhlükəsiz ödəniş linki',
      ru: 'Безопасная ссылка на оплату — отправь её родителю',
    },
  },
  {
    path: 'copy.pricing.c3B3',
    text: {
      en: 'Guided portal help + free uni swap',
      az: 'Portal bələdçiliyi + pulsuz dəyişmə',
      ru: 'Помощь с порталом + бесплатная замена',
    },
  },
  {
    path: 'copy.faq.a3',
    text: {
      en: 'Never. You sign in to each portal yourself with your own email. Your counselor tells you what goes in each field and which file to upload, and you always click Submit.',
      az: 'Heç vaxt. Hər portala öz e-poçtunla özün daxil olursan. Məsləhətçin hansı xanaya nə yazmalı və hansı faylı yükləməli olduğunu deyir, “Göndər”i isə həmişə sən basırsan.',
      ru: 'Никогда. В портал ты входишь сам, со своей почты. Консультант подсказывает, что вписать и какой файл загрузить, а отправку всегда подтверждаешь ты.',
    },
  },
  {
    path: 'copy.faq.a5',
    text: {
      en: 'Yes. Once you pick your universities, you get one clear checkout link to send to your parent in any messenger. Your parent sees the exact list and pays securely from their own phone in seconds.',
      az: 'Bəli. Universitetlərini seçdikdən sonra valideyninə istənilən messencerlə və ya e-poçtla göndərə biləcəyin təhlükəsiz ödəniş linki alırsan. Valideynin dəqiq siyahını görür və saniyələr içində təhlükəsiz ödəyir.',
      ru: 'Да. Выбрав вузы, ты получаешь ссылку на оплату — отправь её родителю в любом мессенджере. Родитель увидит точный список и безопасно оплатит за пару секунд.',
    },
  },
  {
    path: 'heroChat.2.agent',
    text: {
      en: 'All 4 documents passed our check. Want me to walk you through the Polimi portal, field by field?',
      az: '4 sənədinin hamısı yoxlanışdan keçdi. Polimi portalını xana-xana birlikdə keçək?',
      ru: 'Все 4 документа прошли проверку. Пройдём портал Polimi вместе, поле за полем?',
    },
  },
  {
    path: 'demo.stageTags.3',
    text: { en: 'COUNSELOR GUIDE', az: 'PORTAL BƏLƏDÇİSİ', ru: 'ПОДСКАЗКИ ПО ПОРТАЛУ' },
  },
  {
    path: 'demo.browser.ready',
    text: { en: 'FIELD 3 / 3', az: 'XANA 3 / 3', ru: 'ПОЛЕ 3 / 3' },
  },
  {
    path: 'demo.browser.note',
    text: {
      en: 'Field 3: type your converted GPA, 3.70 — not 92/100.',
      az: 'Xana 3: çevrilmiş GPA-nı yaz — 3.70, amma 92/100 yox.',
      ru: 'Поле 3: впиши GPA после пересчёта — 3.70, а не исходные 92/100.',
    },
  },
  {
    path: 'demo.browser.lock',
    text: { en: '● YOU CLICK SUBMIT', az: '● GÖNDƏRİ SƏN BASIRSAN', ru: '● ОТПРАВЛЯЕШЬ ТЫ' },
  },
];

/** The demo 04 rail's heading (the mockup hard-codes "Co-Pilot" in its canvas builder): the counselor. */
export const DEMO_RAIL_TITLE: Readonly<Record<UiLocale, string>> = {
  en: 'Counselor',
  az: 'Məsləhətçi',
  ru: 'Консультант',
};

/** A deep copy of `tree` with every FOUNDER_LINES entry under `root` (`copy`, `heroChat`, `demo`) set to its `locale` text. */
export function withFounderLines<T>(root: 'copy' | 'heroChat' | 'demo', tree: T, locale: UiLocale): T {
  const out = structuredClone(tree);
  for (const line of FOUNDER_LINES) {
    const [head, ...rest] = line.path.split('.');
    if (head !== root || rest.length === 0) continue;
    let node: unknown = out;
    for (const key of rest.slice(0, -1)) node = (node as Record<string, unknown>)[key];
    const last = rest[rest.length - 1] ?? '';
    const parent = node as Record<string, unknown>;
    if (typeof parent[last] !== 'string') throw new Error(`founder copy: no text slot at ${line.path}`);
    parent[last] = line.text[locale];
  }
  return out;
}
