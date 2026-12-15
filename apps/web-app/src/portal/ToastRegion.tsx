import { createPortal } from 'preact/compat';
import { m } from '../i18n';
import { holdToast, releaseToast, toast, toastUndo, undoToast } from '../toast';

/**
 * The mockup's `.portal-toast` and its live region, rendered as a child of `<body>` OUTSIDE `#app` (R4c N-Q): a modal makes `#app` inert,
 * and a toast fired while it is open (story downloaded, caption copied) must still be announced. The visible pill appears with its text;
 * the always-present live region is what a screen reader hears. Pointer or keyboard focus on the pill holds it (the Undo stays reachable,
 * WCAG 2.2.1); leaving it restarts the timer.
 */
export function ToastRegion() {
  return createPortal(
    <>
      <div class="sr-only" role="status" aria-live="polite">
        {toast.value ?? ''}
      </div>
      <div
        class="portal-toast"
        hidden={toast.value === null}
        onMouseEnter={holdToast}
        onMouseLeave={releaseToast}
        onFocusIn={holdToast}
        onFocusOut={releaseToast}
      >
        <span aria-hidden="true">{toast.value}</span>
        {toastUndo.value !== null && (
          <button type="button" class="toast-undo-btn" onClick={undoToast}>
            {m.value['toast.undo']}
          </button>
        )}
      </div>
    </>,
    document.body,
  );
}
