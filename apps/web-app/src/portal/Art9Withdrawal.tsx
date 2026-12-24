import { useQueryClient } from '@tanstack/preact-query';
import { useRef, useState } from 'preact/hooks';
import { APPS_COPY } from '../applications/copy';
import { t } from '../i18n';
import { locale } from '../locale';
import { regulated } from '../regulated';
import { showToast } from '../toast';
import { withdrawArt9 } from './account';
import { ConfirmDialog } from './ConfirmDialog';

/**
 * GDPR Art. 7(3): the student's own withdrawal of the Art. 9 consent, in COPY-U1's words (`consent.art9_health.*`). Those words speak of
 * ALL stored health files, so both places that show them (Settings and the health line of a checklist) withdraw all of them: what is
 * confirmed is what happens. The server also takes a single document, but no approved text describes that act (UPSTREAM).
 */
function WithdrawDialog(props: {
  readonly returnFocus: { readonly current: HTMLElement | null };
  readonly onClose: () => void;
  /** How many documents the server withdrew; not called when the request failed (a toast says why). */
  readonly onDone: (count: number) => void;
}) {
  const queryClient = useQueryClient();
  const label = regulated('consent.art9_health.withdraw_label');
  return (
    <ConfirmDialog
      id="art9Withdraw"
      title={label}
      body={regulated('consent.art9_health.withdraw_confirm')}
      cancel={APPS_COPY[locale.value].cancel}
      confirm={label}
      onCancel={props.onClose}
      onConfirm={async () => {
        const count = await withdrawArt9(queryClient);
        if (count !== null) props.onDone(count);
        props.onClose();
      }}
      returnFocus={props.returnFocus}
    />
  );
}

/**
 * The Settings row. Always there: a health file may belong to an application that is no longer listed, and the right does not depend on it.
 * With nothing stored the server answers 0, and nothing is claimed to have been deleted.
 */
export function Art9SettingsRow() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <div class="settings-row" id="settingsArt9Row">
      <button
        type="button"
        class="text-action-btn art9-withdraw"
        ref={button}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {regulated('consent.art9_health.withdraw_label')}
      </button>
      {open && (
        <WithdrawDialog
          returnFocus={button}
          onClose={() => setOpen(false)}
          onDone={(count) =>
            showToast(count > 0 ? regulated('consent.art9_health.withdrawn_notice') : t.value.settings.saved)
          }
        />
      )}
    </div>
  );
}

/** The same act on a health line of the checklist, while the line holds a file (`available`); afterwards the outcome stays on the line. */
export function Art9Withdrawal(props: { readonly available: boolean }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  // the button is gone once the file is: focus then lands on the outcome
  const box = useRef<HTMLDivElement>(null);
  return (
    <div class="app-art9-withdrawal" ref={box} tabIndex={-1} role="status">
      {props.available ? (
        <button
          type="button"
          class="text-action-btn art9-withdraw"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          {regulated('consent.art9_health.withdraw_label')}
        </button>
      ) : (
        done && <p class="app-check-detail">{regulated('consent.art9_health.withdrawn_notice')}</p>
      )}
      {open && (
        <WithdrawDialog
          returnFocus={box}
          onClose={() => setOpen(false)}
          onDone={(count) => setDone(count > 0)}
        />
      )}
    </div>
  );
}
