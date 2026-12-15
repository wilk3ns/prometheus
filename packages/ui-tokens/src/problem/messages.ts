import type { UiLocale } from '../locale.js';

/**
 * Studio-authored error microcopy (ADR-S-T7-17: UI microcopy, not regulated text). Parents and students both read it, so it uses the polite
 * `Siz` / `Вы` register throughout. az/ru await native review before T8 (ARCHITECT-T7-PLAN UPSTREAM_FLAGS 5). It never names a price, a
 * deadline or a legal rule: the surface that owns that rule renders it.
 */
export type ProblemKind =
  | 'network'
  | 'timeout'
  | 'session'
  | 'forbidden'
  | 'step_up'
  | 'verification'
  | 'not_found'
  | 'gone'
  | 'rate_limited'
  | 'validation'
  | 'incomplete'
  | 'too_large'
  | 'conflict'
  | 'in_progress'
  | 'price_changed'
  | 'quote_expired'
  | 'not_possible'
  | 'unavailable'
  | 'internal'
  | 'regulated';

type Text = { readonly title: string; readonly body: string };

export const MESSAGES: Readonly<Record<UiLocale, Readonly<Record<ProblemKind, Text>>>> = {
  en: {
    network: { title: 'Connection lost', body: 'Check your internet connection and try again.' },
    timeout: {
      title: 'This is taking too long',
      body: 'The server did not answer in time. Please try again.',
    },
    session: { title: 'Your session has ended', body: 'Sign in again to continue.' },
    forbidden: { title: 'No access', body: 'You do not have permission for this action.' },
    step_up: {
      title: 'Confirm it is you',
      body: 'This action needs a fresh confirmation with your passkey.',
    },
    verification: { title: 'We could not verify this browser', body: 'Refresh the page and try again.' },
    not_found: { title: 'Not found', body: 'This page or item may have been moved or removed.' },
    gone: { title: 'This link is no longer active', body: 'It has expired or has already been used.' },
    rate_limited: { title: 'Too many attempts', body: 'Please wait a moment and try again.' },
    validation: {
      title: 'Please check the details',
      body: 'Some fields need a correction before you continue.',
    },
    incomplete: {
      title: 'A required step is missing',
      body: 'Complete the required step on this page to continue.',
    },
    too_large: {
      title: 'Too large',
      body: 'The file or message is too large. Please make it smaller and try again.',
    },
    conflict: {
      title: 'This was changed in the meantime',
      body: 'Refresh to see the latest version, then try again.',
    },
    in_progress: {
      title: 'Still in progress',
      body: 'An earlier request is still being processed. Please try again a little later.',
    },
    price_changed: {
      title: 'The price has been updated',
      body: 'Please review the new total before you continue.',
    },
    quote_expired: { title: 'This quote has expired', body: 'Refresh to get an updated quote.' },
    not_possible: {
      title: 'This is not possible right now',
      body: 'The request does not meet the conditions of this step.',
    },
    unavailable: {
      title: 'Temporarily unavailable',
      body: 'This service is busy right now. Please try again in a few minutes.',
    },
    internal: {
      title: 'Something went wrong on our side',
      body: 'Please try again. If it keeps happening, contact support.',
    },
    regulated: { title: 'Important notice', body: '' },
  },
  az: {
    network: { title: 'Bağlantı kəsildi', body: 'İnternet bağlantınızı yoxlayın və yenidən cəhd edin.' },
    timeout: { title: 'Cavab gecikir', body: 'Server vaxtında cavab vermədi. Yenidən cəhd edin.' },
    session: { title: 'Sessiyanın müddəti bitib', body: 'Davam etmək üçün yenidən daxil olun.' },
    forbidden: { title: 'Giriş icazəsi yoxdur', body: 'Bu əməliyyat üçün icazəniz yoxdur.' },
    step_up: {
      title: 'Kimliyinizi təsdiqləyin',
      body: 'Bu əməliyyat üçün passkey ilə yenidən təsdiq lazımdır.',
    },
    verification: {
      title: 'Brauzeri yoxlamaq mümkün olmadı',
      body: 'Səhifəni yeniləyin və yenidən cəhd edin.',
    },
    not_found: { title: 'Tapılmadı', body: 'Bu səhifə və ya element köçürülmüş, yaxud silinmiş ola bilər.' },
    gone: { title: 'Bu keçid artıq aktiv deyil', body: 'Onun müddəti bitib və ya o, artıq istifadə olunub.' },
    rate_limited: { title: 'Həddindən artıq cəhd', body: 'Bir az gözləyin və yenidən cəhd edin.' },
    validation: {
      title: 'Məlumatları yoxlayın',
      body: 'Davam etməzdən əvvəl bəzi xanaları düzəltmək lazımdır.',
    },
    incomplete: {
      title: 'Tələb olunan addım tamamlanmayıb',
      body: 'Davam etmək üçün bu səhifədəki tələb olunan addımı tamamlayın.',
    },
    too_large: {
      title: 'Həcm çox böyükdür',
      body: 'Fayl və ya mesaj çox böyükdür. Həcmini azaldıb yenidən cəhd edin.',
    },
    conflict: {
      title: 'Bu arada dəyişiklik olub',
      body: 'Son versiyanı görmək üçün səhifəni yeniləyin və yenidən cəhd edin.',
    },
    in_progress: {
      title: 'Hələ icra olunur',
      body: 'Əvvəlki sorğu hələ icra olunur. Bir az sonra yenidən cəhd edin.',
    },
    price_changed: {
      title: 'Qiymət yenilənib',
      body: 'Davam etməzdən əvvəl yeni ümumi məbləği nəzərdən keçirin.',
    },
    quote_expired: {
      title: 'Qiymət təklifinin müddəti bitib',
      body: 'Yenilənmiş təklif almaq üçün səhifəni yeniləyin.',
    },
    not_possible: { title: 'Bu, hazırda mümkün deyil', body: 'Sorğu bu addımın şərtlərinə uyğun deyil.' },
    unavailable: {
      title: 'Müvəqqəti əlçatan deyil',
      body: 'Xidmət hazırda məşğuldur. Bir neçə dəqiqədən sonra yenidən cəhd edin.',
    },
    internal: {
      title: 'Bizim tərəfdə xəta baş verdi',
      body: 'Yenidən cəhd edin. Problem təkrarlanarsa, dəstək xidmətinə müraciət edin.',
    },
    regulated: { title: 'Vacib bildiriş', body: '' },
  },
  ru: {
    network: { title: 'Нет соединения', body: 'Проверьте подключение к интернету и попробуйте ещё раз.' },
    timeout: { title: 'Слишком долгое ожидание', body: 'Сервер не ответил вовремя. Попробуйте ещё раз.' },
    session: { title: 'Сеанс завершён', body: 'Войдите снова, чтобы продолжить.' },
    forbidden: { title: 'Нет доступа', body: 'У вас нет прав на это действие.' },
    step_up: {
      title: 'Подтвердите, что это вы',
      body: 'Для этого действия нужно заново подтвердить вход с помощью passkey.',
    },
    verification: { title: 'Не удалось проверить браузер', body: 'Обновите страницу и попробуйте ещё раз.' },
    not_found: { title: 'Не найдено', body: 'Возможно, страница или элемент были перемещены или удалены.' },
    gone: {
      title: 'Ссылка больше не действует',
      body: 'Срок её действия истёк, или она уже была использована.',
    },
    rate_limited: { title: 'Слишком много попыток', body: 'Подождите немного и попробуйте снова.' },
    validation: { title: 'Проверьте данные', body: 'Перед продолжением нужно исправить некоторые поля.' },
    incomplete: {
      title: 'Не выполнен обязательный шаг',
      body: 'Чтобы продолжить, выполните обязательный шаг на этой странице.',
    },
    too_large: {
      title: 'Слишком большой размер',
      body: 'Файл или сообщение слишком велики. Уменьшите размер и попробуйте снова.',
    },
    conflict: {
      title: 'Данные успели измениться',
      body: 'Обновите страницу, чтобы увидеть актуальную версию, и попробуйте снова.',
    },
    in_progress: {
      title: 'Запрос ещё обрабатывается',
      body: 'Предыдущий запрос ещё обрабатывается. Попробуйте чуть позже.',
    },
    price_changed: {
      title: 'Цена обновилась',
      body: 'Пожалуйста, проверьте новую итоговую сумму, прежде чем продолжить.',
    },
    quote_expired: {
      title: 'Срок действия расчёта истёк',
      body: 'Обновите страницу, чтобы получить новый расчёт.',
    },
    not_possible: { title: 'Сейчас это невозможно', body: 'Запрос не соответствует условиям этого шага.' },
    unavailable: {
      title: 'Временно недоступно',
      body: 'Сервис сейчас перегружен. Попробуйте через несколько минут.',
    },
    internal: {
      title: 'Что-то пошло не так на нашей стороне',
      body: 'Попробуйте ещё раз. Если ошибка повторится, обратитесь в поддержку.',
    },
    regulated: { title: 'Важное уведомление', body: '' },
  },
};

export const ACTION_LABELS: Readonly<
  Record<
    UiLocale,
    Readonly<Record<'retry' | 'refresh' | 'sign_in' | 'step_up' | 'review' | 'go_back', string>>
  >
> = {
  en: {
    retry: 'Try again',
    refresh: 'Refresh',
    sign_in: 'Sign in',
    step_up: 'Confirm',
    review: 'Review the new total',
    go_back: 'Go back',
  },
  az: {
    retry: 'Yenidən cəhd edin',
    refresh: 'Yeniləyin',
    sign_in: 'Daxil olun',
    step_up: 'Təsdiqləyin',
    review: 'Yeni məbləğə baxın',
    go_back: 'Geri qayıdın',
  },
  ru: {
    retry: 'Попробовать снова',
    refresh: 'Обновить',
    sign_in: 'Войти',
    step_up: 'Подтвердить',
    review: 'Посмотреть новую сумму',
    go_back: 'Назад',
  },
};

export const FIELD_HINT: Readonly<Record<UiLocale, string>> = {
  en: 'Check this field.',
  az: 'Bu xananı yoxlayın.',
  ru: 'Проверьте это поле.',
};
