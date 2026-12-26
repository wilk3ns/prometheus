import { apiPath, failureView } from '@prometheus/api-client';
import { useEffect, useState } from 'preact/hooks';
import { runtimeConfig } from '../config';
import { telegramDeepLink } from '../links';
import { locale } from '../locale';
import { failureText } from '../regulated';
import { session } from '../session/app-session';
import { Modal } from './Modal';
import { STUDIO_COPY } from './studio-copy';
import './mb5.css';

export interface TelegramLinkState {
  readonly href: string;
  readonly expiresAt: number;
}

/**
 * `POST /account/telegram-link` (ENG-T3): a fresh 10-minute `@PrometheusEduBot` deep link (`https://t.me/<bot>?start=<token>`). The token is
 * a bearer secret: shown and opened by the student only, never stored; a fresh Idempotency-Key per request (each click is a new link). An
 * answer that is not exactly a t.me deep link to the deployment's bot is refused (`telegramDeepLink`). Never called while Telegram is off
 * (`telegramBot: null`): no entry to the sheet is shown then.
 */
export async function mintTelegramLink(): Promise<TelegramLinkState> {
  const bot = runtimeConfig().telegramBot;
  if (bot === null) throw new Error('Telegram is off in this deployment');
  const answer = await session.api.post<{ readonly deep_link?: unknown; readonly expires_at?: unknown }>(
    apiPath`/api/v1/account/telegram-link`,
    undefined,
    { idempotencyKey: crypto.randomUUID() },
  );
  const href = telegramDeepLink(answer.deep_link, bot);
  const expiresAt = typeof answer.expires_at === 'string' ? Date.parse(answer.expires_at) : Number.NaN;
  if (href === null || Number.isNaN(expiresAt))
    throw new Error('the Telegram link answer carries no usable link');
  return { href, expiresAt };
}

const mmss = (seconds: number): string => {
  const s = Math.max(0, seconds);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * The Telegram link sheet, STUDIO-designed in the mockup's modal grammar (`.modal-backdrop` > `.modal-panel`, title head with the close ×,
 * an action row): the link minted on open, its countdown, Open (a plain link to t.me, new tab) and Copy ("Copied" only when the clipboard
 * took it), a new link once expired. No QR code: drawing one needs a dependency this lane may not add (listed in the hand-back).
 * CONTRACT_GAP: no route says whether the account is already linked, and none unlinks it.
 */
export function TelegramLinkModal(props: {
  readonly onClose: () => void;
  readonly returnFocus: HTMLElement | null;
}) {
  const copy = STUDIO_COPY[locale.value];
  const [link, setLink] = useState<TelegramLinkState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const mint = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    mintTelegramLink()
      .then((next) => {
        setLink(next);
        setNow(Date.now());
      })
      .catch((failure: unknown) => {
        const text = failureText(failureView(failure));
        setError(text === null ? copy.telegram.failed : `${copy.telegram.failed} ${text.body}`);
      })
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    mint();
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one link per opening of the sheet
  }, []);

  const left = link === null ? 0 : Math.floor((link.expiresAt - now) / 1000);
  const live = link !== null && left > 0;
  return (
    <Modal
      id="telegramLinkModal"
      labelledBy="telegramLinkTitle"
      panelClass="modal-telegram"
      onClose={props.onClose}
      returnFocus={props.returnFocus}
    >
      <div class="modal-head">
        <div>
          <span class="mono-tag-stone">@{runtimeConfig().telegramBot}</span>
          <h2 class="modal-title" id="telegramLinkTitle" data-copy-pending="mb5-state">
            {copy.telegram.modalTitle}
          </h2>
        </div>
        <button
          type="button"
          class="icon-btn-light modal-close-x"
          aria-label={copy.close}
          onClick={props.onClose}
        >
          ✕
        </button>
      </div>
      <p class="swap-note" data-copy-pending="mb5-state">
        {copy.telegram.modalBody}
      </p>
      {busy && (
        <p class="swap-note" role="status" data-copy-pending="mb5-state">
          {copy.telegram.minting}
        </p>
      )}
      {link !== null && (
        <span
          class="ttl-pill-mono"
          role="timer"
          id="telegramLinkTtl"
          data-copy-pending="mb5-state"
          aria-live="off"
        >
          {live ? copy.telegram.expiresIn(mmss(left)) : copy.telegram.expired}
        </span>
      )}
      <div class="telegram-link-actions">
        {live ? (
          <>
            <a
              href={link.href}
              class="btn-charcoal-md"
              id="telegramOpenLink"
              target="_blank"
              rel="noopener noreferrer"
              data-copy-pending="mb5-state"
            >
              {copy.telegram.open}
            </a>
            <button
              type="button"
              class="btn-outline-md"
              id="telegramCopyLink"
              data-copy-pending="mb5-state"
              onClick={() => {
                navigator.clipboard?.writeText(link.href).then(
                  () => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  },
                  () => undefined,
                );
              }}
            >
              {copied ? copy.telegram.copied : copy.telegram.copy}
            </button>
          </>
        ) : (
          !busy && (
            <button
              type="button"
              class="btn-charcoal-md"
              id="telegramNewLink"
              data-copy-pending="mb5-state"
              onClick={mint}
            >
              {copy.telegram.newLink}
            </button>
          )
        )}
      </div>
      {error !== null && (
        <div class="forgiving-helper" role="alert" id="telegramLinkError" data-copy-pending="mb5-state">
          {error}
        </div>
      )}
    </Modal>
  );
}

/**
 * The Settings row (STUDIO, the mockup's `.settings-row` language): title, description, "Connect Telegram". Not shown while Telegram is
 * off in this deployment (ADR-S-T8-04 `telegramBot: null`; ENG-T8 §1.2 item 3: email and the web counselor remain).
 */
export function TelegramSettingsRow() {
  const copy = STUDIO_COPY[locale.value];
  const [open, setOpen] = useState(false);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  if (runtimeConfig().telegramBot === null) return null;
  return (
    <div class="settings-row" id="settingsTelegramRow">
      <div>
        <strong class="toggle-title" data-copy-pending="mb5-state">
          {copy.telegram.title}
        </strong>
        <p class="toggle-desc" data-copy-pending="mb5-state">
          {copy.telegram.desc}
        </p>
      </div>
      <button
        type="button"
        class="btn-outline-sm"
        id="settingsTelegramBtn"
        aria-haspopup="dialog"
        data-copy-pending="mb5-state"
        onClick={(event) => {
          setOpener(event.currentTarget);
          setOpen(true);
        }}
      >
        {copy.telegram.connect}
      </button>
      {open && <TelegramLinkModal onClose={() => setOpen(false)} returnFocus={opener} />}
    </div>
  );
}
