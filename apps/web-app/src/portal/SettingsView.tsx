import { createPortal } from 'preact/compat';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { meQuery, sessionsQuery } from '../data';
import { m, t } from '../i18n';
import { regulated } from '../regulated';
import { locale } from '../locale';
import { changeLanguage, deleteAccount, erased, revokeSession, setAnalytics } from './account';
import { PORTAL_LOCALES } from './link';
import { TelegramSettingsRow } from './TelegramLink';

type Text = { readonly title: string; readonly body: string };

/**
 * A readable device name from the stored user-agent line (`user_agent_summary` arrives as the raw User-Agent): "Chrome · Windows".
 * Display formatting only; an unrecognised line is shown as it is (shortened), never guessed.
 */
export function deviceLabel(ua: string): string {
  const browser = (
    [
      ['Edge', /\bEdg(?:e|A|iOS)?\//],
      ['Opera', /\bOPR\//],
      ['Firefox', /\b(?:Firefox|FxiOS)\//],
      ['Chrome', /\b(?:Chrome|CriOS)\//],
      ['Safari', /\bVersion\/[\d.]+.*Safari\//],
    ] as const satisfies readonly (readonly [string, RegExp])[]
  ).find(([, pattern]) => pattern.test(ua))?.[0];
  const os = (
    [
      ['iOS', /\b(?:iPhone|iPad|iPod)\b/],
      ['Android', /\bAndroid\b/],
      ['Windows', /\bWindows\b/],
      ['macOS', /\bMac OS X\b/],
      ['Linux', /\bLinux\b/],
    ] as const satisfies readonly (readonly [string, RegExp])[]
  ).find(([, pattern]) => pattern.test(ua))?.[0];
  if (browser !== undefined && os !== undefined) return `${browser} · ${os}`;
  return ua.length > 60 ? `${ua.slice(0, 57)}…` : ua;
}

/**
 * Settings: PORT of vault mockup/dashboard.html `#viewSettings` (`.surface-card.settings-card`, `.settings-row`, `.toggle-title`,
 * `.toggle-desc`, `.segmented-inline` / `.seg-btn`, `.switch-btn`) wired to the real account:
 *  - Portal language -> `PUT /profile {preferred_language}` (the same act as the rail switch);
 *  - deadline check-ins: the mockup's switch, shown on and not operable (no route sets it: CONTRACT_GAP, and the reminders are part of
 *    the service), with the studio line saying so;
 *  - analytics: COPY-U1 `account.privacy.analytics_toggle_label` as the title (regulated), the mockup's description, `PATCH /me/privacy`;
 *  - the mockup's "AZ_VAT_REGIME Display Mode (QA)" row is a mockup simulation control and is not built (listed in the hand-back).
 * Studio-designed in the same card language (no mockup draws them): signed-in devices (`GET`/`DELETE /auth/sessions`) and account
 * deletion (COPY-U1 `account.delete.*`, a confirmation dialog in the mockup's `.modal-backdrop` / `.modal-panel` grammar).
 */
export function SettingsView() {
  const queryClient = useQueryClient();
  const me = useQuery(meQuery());
  const sessions = useQuery(sessionsQuery());
  const [confirming, setConfirming] = useState(false);
  const [refusal, setRefusal] = useState<Text | null>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const copy = t.value.settings;
  const mock = m.value;
  const analyticsOn = me.data === undefined ? null : !me.data.analytics_opt_out;
  // spelled-out month: the `medium` style renders az as "2026 M12 14" in Chromium's data
  const dateFormat = new Intl.DateTimeFormat(locale.value, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  return (
    <section class="view-pane" id="viewSettings" aria-labelledby="viewSettingsTitle">
      <header class="view-header">
        <p class="view-kicker">{mock['settings.kicker']}</p>
        <h1 class="view-title" id="viewSettingsTitle">
          {mock['settings.title']}
        </h1>
      </header>

      <div class="surface-card settings-card">
        <div class="settings-row">
          <div>
            <strong class="toggle-title" id="settingsLangTitle">
              {mock['settings.langTitle']}
            </strong>
            <p class="toggle-desc">{mock['settings.langDesc']}</p>
          </div>
          <div class="segmented-inline" role="group" aria-labelledby="settingsLangTitle">
            {PORTAL_LOCALES.map((code) => (
              <button
                key={code}
                type="button"
                class={`seg-btn${code === locale.value ? ' is-active' : ''}`}
                aria-pressed={code === locale.value}
                lang={code}
                onClick={() => {
                  if (code !== locale.value) void changeLanguage(queryClient, code);
                }}
              >
                {code.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        <div class="settings-row">
          <div>
            <strong class="toggle-title" id="settingsRemindersTitle">
              {mock['settings.remindersTitle']}
            </strong>
            <p class="toggle-desc" id="settingsRemindersDesc">
              {mock['settings.remindersDesc']} {copy.remindersFixed}
            </p>
          </div>
          <button
            type="button"
            class="switch-btn is-on"
            role="switch"
            aria-checked="true"
            aria-labelledby="settingsRemindersTitle"
            aria-describedby="settingsRemindersDesc"
            disabled
          >
            <span class="switch-thumb" />
          </button>
        </div>

        {/* STUDIO (T7 M-B5): the Telegram channel the reminders row names (link sheet; no linked-state or unlink route) */}
        <TelegramSettingsRow />

        <div class="settings-row">
          <div>
            <strong class="toggle-title" id="settingsAnalyticsTitle">
              {regulated('account.privacy.analytics_toggle_label')}
            </strong>
            <p class="toggle-desc">{mock['settings.gdprDesc']}</p>
          </div>
          <button
            type="button"
            class={`switch-btn${analyticsOn === true ? ' is-on' : ''}`}
            role="switch"
            aria-checked={analyticsOn === true}
            aria-labelledby="settingsAnalyticsTitle"
            disabled={analyticsOn === null}
            onClick={() => {
              if (analyticsOn !== null) void setAnalytics(queryClient, !analyticsOn);
            }}
          >
            <span class="switch-thumb" />
          </button>
        </div>
      </div>

      <div class="surface-card settings-card settings-card-stack">
        <div class="settings-card-head">
          <h2 class="section-label" id="settingsSessionsTitle">
            {copy.sessionsTitle}
          </h2>
          <p class="toggle-desc">{copy.sessionsDesc}</p>
        </div>
        <ul class="settings-session-list" aria-labelledby="settingsSessionsTitle">
          {(sessions.data ?? []).map((row) => (
            <li class="settings-row" key={row.id}>
              <div>
                <strong class="toggle-title">
                  {row.user_agent_summary === null ? copy.unknownDevice : deviceLabel(row.user_agent_summary)}
                  {row.current && <span class="mono-tag-stone settings-current-tag">{copy.thisDevice}</span>}
                </strong>
                <p class="toggle-desc">{copy.since(dateFormat.format(new Date(row.created_at)))}</p>
              </div>
              <button
                type="button"
                class="btn-outline-sm"
                onClick={() => void revokeSession(queryClient, row.id, row.current)}
              >
                {row.current ? copy.signOutHere : copy.revoke}
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div class="surface-card settings-card">
        <div class="settings-row">
          <div>
            <strong class="toggle-title">{copy.deleteTitle}</strong>
            <p class="toggle-desc">{copy.deleteDesc}</p>
          </div>
          <button
            type="button"
            class="btn-outline-sm settings-danger-btn"
            ref={deleteButton}
            onClick={() => {
              setRefusal(null);
              setConfirming(true);
            }}
          >
            {regulated('account.delete.button')}
          </button>
        </div>
        {refusal !== null && (
          <p class="locked-explain-strip" role="alert">
            {refusal.body}
          </p>
        )}
      </div>

      {confirming && (
        <DeleteDialog
          onCancel={() => setConfirming(false)}
          onConfirm={async () => {
            const refused = await deleteAccount(queryClient);
            if (refused === null) {
              erased(queryClient);
              return;
            }
            setConfirming(false);
            setRefusal(refused);
          }}
          returnFocus={deleteButton}
        />
      )}
    </section>
  );
}

/** The deletion confirmation: the mockup's modal grammar (`.modal-backdrop` > `.modal-panel`, `.modal-head`, `.modal-actions-row`). */
function DeleteDialog(props: {
  readonly onCancel: () => void;
  readonly onConfirm: () => Promise<void>;
  /** Where focus goes when the dialog closes (after #app is interactive again: an inert element cannot take focus). */
  readonly returnFocus: { readonly current: HTMLElement | null };
}) {
  const panel = useRef<HTMLDivElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  // read by the key handler bound once for the dialog's life
  const busyRef = useRef(false);
  const copy = t.value.settings;

  useLayoutEffect(() => {
    // R4a M-5: the dialog is modal: the app behind it is inert while it is open (it renders into <body>, outside #app)
    const app = document.getElementById('app');
    if (app !== null) app.inert = true;
    keep.current?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        // never while the DELETE is in flight: the outcome is shown in this dialog's context
        if (!busyRef.current) props.onCancel();
        return;
      }
      if (event.key !== 'Tab' || panel.current === null) return;
      // focus stays inside the dialog; while busy (both buttons disabled) it stays on the panel itself
      const focusable = [...panel.current.querySelectorAll<HTMLElement>('button:not([disabled])')];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) {
        event.preventDefault();
        panel.current.focus();
        return;
      }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (app !== null) app.inert = false;
      props.returnFocus.current?.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bound once for the dialog's life
  }, []);

  return createPortal(
    <div
      class="modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busyRef.current) props.onCancel();
      }}
    >
      <div
        class="modal-panel"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="deleteDialogTitle"
        aria-describedby="deleteDialogBody"
        aria-busy={busy}
        tabIndex={-1}
        ref={panel}
      >
        <div class="modal-head">
          <h2 class="modal-title" id="deleteDialogTitle">
            {copy.deleteTitle}
          </h2>
        </div>
        <p class="fb-modal-sub" id="deleteDialogBody">
          {regulated('account.delete.confirm')}
        </p>
        <div class="modal-actions-row">
          <button type="button" class="btn-outline-md" ref={keep} disabled={busy} onClick={props.onCancel}>
            {copy.keep}
          </button>
          <button
            type="button"
            class="btn-charcoal-md settings-danger-confirm"
            disabled={busy}
            onClick={() => {
              busyRef.current = true;
              setBusy(true);
              panel.current?.focus();
              void props.onConfirm().finally(() => {
                busyRef.current = false;
                setBusy(false);
              });
            }}
          >
            {regulated('account.delete.button')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
