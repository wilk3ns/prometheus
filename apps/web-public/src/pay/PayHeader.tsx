import type { ComponentChildren } from 'preact';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { MOCKUP_PAY } from '../mockup/pay-copy';
import { WORDMARK_PATH } from '../mockup/wordmark';
import { PAY_UI } from './copy';

/**
 * BLOCK 1 of vault mockup/pay.html @ 48798e0, ported 1:1 (skip link, sticky header, wordmark, AZ/RU/EN pill, trust sub-bar with the calm
 * TTL pill). The static shell (pages/pay/index.astro) renders this same component server-side, so the app's first render swaps nothing in
 * the header (no layout shift). PORT changes: the wordmark links to the public landing in a NEW TAB (pay. holds the order and the ticks in
 * memory only; leaving the tab would lose them, R3a MED-6), the language group and the home link have localized names (a11y).
 */
const LOCALES: readonly UiLocale[] = ['az', 'ru', 'en'];

export function PayHeader(props: {
  readonly locale: UiLocale;
  readonly homeHref: string;
  /** Without it (the static shell, a dead link) the buttons render but do nothing until the app takes over. */
  readonly onLocale?: (locale: UiLocale) => void;
  /** The TTL pill, shown only while a live order is on screen. */
  readonly ttl?: ComponentChildren;
}) {
  const m = MOCKUP_PAY[props.locale];
  const ui = PAY_UI[props.locale];
  return (
    <>
      <a class="skip-link" href="#payMain" id="skipLink">
        {m.skip}
      </a>
      <header class="pay-header">
        <div class="pay-header-inner">
          <a
            href={props.homeHref}
            class="brand-wordmark"
            aria-label={`${ui.home} ${ui.newTab}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            <svg
              class="wordmark-svg"
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 263 56"
              fill="none"
              aria-hidden="true"
            >
              <path class="wordmark-letters-light" d={WORDMARK_PATH} />
              <circle class="wordmark-dot-light" cx="252.93" cy="37.9" r="4.1" />
            </svg>
          </a>

          <div class="lang-switch-pill" role="group" aria-label={ui.languages}>
            {LOCALES.map((code) => (
              <button
                key={code}
                type="button"
                class={code === props.locale ? 'lang-btn is-active' : 'lang-btn'}
                data-lang={code}
                aria-pressed={code === props.locale}
                onClick={() => {
                  if (code !== props.locale) props.onLocale?.(code);
                }}
              >
                {code.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        <div class="pay-trust-subbar">
          <div class="pay-trust-subbar-inner">
            <span class="trust-entity-label" id="trustEntityLabel">
              {m.trustEntity}
            </span>
            {props.ttl}
          </div>
        </div>
      </header>
    </>
  );
}
