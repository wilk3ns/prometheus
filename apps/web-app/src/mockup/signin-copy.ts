import type { UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * PORT (T7 M-B1): the founder's sign-in modal text, byte for byte from `COPY[locale].modal` of vault mockup/app.js @ 48798e0 (the
 * landing's preview & sign-in modal, step 4 "Sign in via Google or Apple"). tests/e2e-web/fitness/mockup-port.test.ts proves every value
 * against the vault. az/ru are the mockup's own and await native review.
 */
export const MOCKUP_SIGNIN_KEYS = [
  'closeLabel',
  'authTitleLogin',
  'authMetaLogin',
  'authTitleVoice',
  'authMetaVoice',
  'authTitleChat',
  'authMetaChat',
  'authGoogle',
  'authApple',
  'authConnectingGoogle',
  'authConnectingApple',
  'authNote',
  'authBackToStart',
] as const;

export type MockupSigninKey = (typeof MOCKUP_SIGNIN_KEYS)[number];

export const MOCKUP_SIGNIN: Readonly<Record<UiLocale, Readonly<Record<MockupSigninKey, string>>>> = {
  en: {
    closeLabel: 'Close modal',
    authTitleLogin: 'Welcome back',
    authMetaLogin: 'Sign in to open your saved shortlist, documents, and 4-minute AI call.',
    authTitleVoice: 'Sign in to save & unlock your call',
    authMetaVoice: 'One tap with Google or Apple — your shortlist stays private and ready.',
    authTitleChat: 'Sign in to save & open silent chat',
    authMetaChat: 'One tap with Google or Apple — continue in silent chat with your shortlist saved.',
    authGoogle: 'Continue with Google',
    authApple: 'Continue with Apple',
    authConnectingGoogle: 'Connecting to Google…',
    authConnectingApple: 'Connecting to Apple…',
    authNote: 'Private by default · Zero spam · Zero agency calls',
    authBackToStart: 'Preview my matches first →',
  },
  az: {
    closeLabel: 'Pəncərəni bağla',
    authTitleLogin: 'Xoş gəldin',
    authMetaLogin: 'Saxlanılmış siyahın, sənədlərin və 4 dəqiqəlik AI zəngin üçün daxil ol.',
    authTitleVoice: 'Siyahını saxla və zəngi aç',
    authMetaVoice: 'Google və ya Apple ilə bir toxunuş — siyahın gizli saxlanılır və pulsuz zəng açılır.',
    authTitleChat: 'Siyahını saxla və səssiz çatı aç',
    authMetaChat: 'Google və ya Apple ilə bir toxunuş — siyahın saxlanılır və səssiz çat açılır.',
    authGoogle: 'Google ilə davam et',
    authApple: 'Apple ilə davam et',
    authConnectingGoogle: 'Google ilə bağlanır…',
    authConnectingApple: 'Apple ilə bağlanır…',
    authNote: 'Tam məxfi · Spam yoxdur · Şirkət zəngləri sıfırdır',
    authBackToStart: 'Əvvəlcə uyğunluqlarıma bax →',
  },
  ru: {
    closeLabel: 'Закрыть окно',
    authTitleLogin: 'С возвращением',
    authMetaLogin: 'Войди, чтобы открыть сохранённые вузы, документы и 4-минутный AI-звонок.',
    authTitleVoice: 'Войди, чтобы сохранить список',
    authMetaVoice: 'Один клик через Google или Apple — список сохранится и откроется бесплатный звонок.',
    authTitleChat: 'Войди, чтобы открыть тихий чат',
    authMetaChat: 'Один клик через Google или Apple — список сохранится и откроется тихий чат.',
    authGoogle: 'Продолжить с Google',
    authApple: 'Продолжить с Apple',
    authConnectingGoogle: 'Подключение к Google…',
    authConnectingApple: 'Подключение к Apple…',
    authNote: 'Полностью приватно · Без спама · Без звонков агентств',
    authBackToStart: 'Сначала посмотреть мои вузы →',
  },
};
