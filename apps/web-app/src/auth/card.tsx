import { LOCALE_NATIVE_NAMES, type UiLocale } from '@prometheus/ui-tokens/locale';
import { problemMessage, type FailureLike } from '@prometheus/ui-tokens/problem';
import type { ComponentChildren } from 'preact';
import { runtimeConfigFailure, siteOrigin } from '../config';
import { ms, t } from '../i18n';
import { LANGUAGE_BUTTON_ORDER, locale, setLocale } from '../locale';
import { CloseIconLarge, WordmarkLight } from '../shell/icons';

/**
 * PORT of the founder's sign-in card (vault mockup/index.html `#previewModalCard`: `.modal-card.pm-card`, `.modal-head.pm-head`,
 * `.pm-head-left` > `.pm-brand-mark`, `.icon-close.pm-close`, `.pm-body`) as a page (`.pm-page`, signin.css). The sign-in, magic-link
 * and Profile Gate screens share it. Allowed changes, listed in the M-B1 hand-back: the card is the page's `<main>` (it is the page, not
 * a dialog over the landing); the close control is a link back to the landing in the shown language; the mockup's Voice/Chat mode tabs
 * (`.pm-mode-tabs`) carry the language choice instead (the app must offer az/ru/en before an account exists; i18n).
 */
export function LandingHref(): string {
  return `${siteOrigin()}/${locale.value}/`;
}

export function LanguageTabs() {
  return (
    <div class="pm-mode-tabs" role="group" aria-label={t.value.signIn.language}>
      {LANGUAGE_BUTTON_ORDER.map((code: UiLocale) => (
        <button
          key={code}
          type="button"
          class={`pm-mode-tab${code === locale.value ? ' is-active' : ''}`}
          aria-pressed={code === locale.value}
          lang={code}
          title={LOCALE_NATIVE_NAMES[code]}
          onClick={() => setLocale(code)}
        >
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

export function PmCard(props: {
  readonly labelledBy: string;
  readonly close: boolean;
  readonly children: ComponentChildren;
}) {
  return (
    <div class="pm-page">
      <main class="modal-card pm-card" aria-labelledby={props.labelledBy}>
        <div class="modal-head pm-head">
          <div class="pm-head-left">
            {/* the offline card of a deployment whose runtime config did not load knows no landing: the mark is then not a link */}
            <a class="pm-brand-mark" {...(runtimeConfigFailure() === null ? { href: LandingHref() } : {})}>
              <WordmarkLight label="prometheus." />
            </a>
          </div>
          <div class="pm-head-actions">
            <LanguageTabs />
            {props.close && (
              <a class="icon-close pm-close" href={LandingHref()} aria-label={ms.value.closeLabel}>
                <CloseIconLarge />
              </a>
            )}
          </div>
        </div>
        <div class="pm-body">{props.children}</div>
      </main>
    </div>
  );
}

/**
 * A sign-in failure as the two lines the card shows. The sign-in routes never answer with a regulated outcome, so the COPY-U1 module
 * (regulated.ts) is fetched only if one ever does: the sign-in chunk stays free of the whole catalogue, and a regulated text is still
 * shown verbatim, never paraphrased.
 */
export async function signInFailureText(
  failure: FailureLike,
): Promise<{ readonly title: string; readonly body: string } | null> {
  const message = problemMessage(failure, locale.value);
  if (message === null) return null;
  if (message.copyKeys !== null) return (await import('../regulated')).failureText(failure);
  return { title: message.title, body: message.body };
}

export function PmError(props: { readonly text: { readonly title: string; readonly body: string } | null }) {
  if (props.text === null) return null;
  return (
    <div class="pm-error" role="alert">
      <strong>{props.text.title}</strong>
      <span>{props.text.body}</span>
    </div>
  );
}
