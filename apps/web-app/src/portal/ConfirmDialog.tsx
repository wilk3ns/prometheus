import { createPortal } from 'preact/compat';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

/**
 * A confirmation of an act that cannot be undone (account deletion, the Art. 9 withdrawal), in the mockup's modal grammar
 * (`.modal-backdrop` > `.modal-panel`, `.modal-head`, `.modal-actions-row`): focus starts on the way out, Tab stays inside, and nothing
 * closes it while the request is in flight.
 */
export function ConfirmDialog(props: {
  /** Prefix of the title and body ids. */
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly cancel: string;
  readonly confirm: string;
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
        aria-labelledby={`${props.id}Title`}
        aria-describedby={`${props.id}Body`}
        aria-busy={busy}
        tabIndex={-1}
        ref={panel}
      >
        <div class="modal-head">
          <h2 class="modal-title" id={`${props.id}Title`}>
            {props.title}
          </h2>
        </div>
        <p class="fb-modal-sub" id={`${props.id}Body`}>
          {props.body}
        </p>
        <div class="modal-actions-row">
          <button type="button" class="btn-outline-md" ref={keep} disabled={busy} onClick={props.onCancel}>
            {props.cancel}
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
            {props.confirm}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
