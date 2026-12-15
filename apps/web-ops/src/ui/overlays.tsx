import type { ComponentChildren } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { CloseIcon } from '../mockup/icons';

/** The mockup's close timing: the panel slides out for 220 ms before it is hidden and focus returns (intelligence.js closeDrawer). */
const CLOSE_MS = 220;

/**
 * Opens a native modal `<dialog>` (top layer: the page behind is inert, Tab cannot leave it, Escape is the platform's) and gives focus
 * back to whatever opened it when it closes. Returns the ref and whether the opening transition class is on.
 */
function useModalDialog(open: boolean, onClose: () => void, initialFocus: () => HTMLElement | null) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  const [shown, setShown] = useState(false);
  const wanted = useRef(open);
  wanted.current = open;
  // the CURRENT close policy, read at the event (a busy modal passes a no-op): an effect re-subscribing after the render would leave a
  // window in which an Escape right after Send runs the previous, closing handler (seen in Chromium)
  const closeNow = useRef(onClose);
  closeNow.current = onClose;

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return undefined;
    if (open) {
      if (!dialog.open) {
        opener.current = document.activeElement;
        dialog.showModal();
        initialFocus()?.focus();
      }
      const frame = requestAnimationFrame(() => setShown(true));
      return () => cancelAnimationFrame(frame);
    }
    setShown(false);
    if (!dialog.open) return undefined;
    const timer = setTimeout(() => {
      dialog.close();
      const back = opener.current;
      opener.current = null;
      // the opener may be gone (its card re-rendered with the server's answer): focus lands on the workspace, never on <body>
      if (back instanceof HTMLElement && back.isConnected) back.focus();
      else document.getElementById('app-main')?.focus();
    }, CLOSE_MS);
    return () => clearTimeout(timer);
    // initialFocus is read once at opening
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return undefined;
    // Escape: the slide-out runs first (the platform would close the dialog at once)
    const cancel = (event: Event) => {
      event.preventDefault();
      closeNow.current();
    };
    // R7 cycle-2 M-15: a second Escape (a close watcher's cancel that is not cancelable) or any other native close shuts the dialog behind
    // the view's back. While the view still wants it open it is shown again at once, with the same state (a request in flight, a lost
    // answer and its key); the close is routed through onClose, which a busy or locked modal ignores and an idle one honours
    const closed = () => {
      if (!wanted.current) return;
      closeNow.current();
      // after the platform has finished closing (its close watcher's processing of this key press): shown again if still wanted
      setTimeout(() => {
        if (wanted.current && !dialog.open && dialog.isConnected) dialog.showModal();
      }, 0);
    };
    dialog.addEventListener('cancel', cancel);
    dialog.addEventListener('close', closed);
    return () => {
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('close', closed);
    };
  }, []);

  return { ref, shown };
}

export interface DrawerProps {
  readonly open: boolean;
  readonly kicker: string;
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ComponentChildren;
  readonly footer: ComponentChildren;
}

/** PORT of the mockup's shared 620px slide-over drawer (`#slideDrawer`): kicker, title, close button, body, footer. */
export function Drawer({ open, kicker, title, onClose, children, footer }: DrawerProps) {
  const close = useRef<HTMLButtonElement>(null);
  const { ref, shown } = useModalDialog(open, onClose, () => close.current);
  return (
    <dialog
      ref={ref}
      class={`slide-drawer${shown ? ' is-open' : ''}`}
      aria-labelledby="drawerTitle"
      onClick={(event) => {
        // a click on the backdrop (outside the panel's box) closes, as the mockup's backdrop does
        if (event.target === ref.current) onClose();
      }}
    >
      <div class="drawer-header">
        <div>
          <div class="drawer-kicker mono">{kicker}</div>
          <h2 class="drawer-title" id="drawerTitle">
            {title}
          </h2>
        </div>
        <button
          ref={close}
          type="button"
          class="drawer-close-btn"
          aria-label="Close drawer (Escape)"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>
      <div class="drawer-body">{children}</div>
      <div class="drawer-footer">{footer}</div>
    </dialog>
  );
}

export interface AuditModalProps {
  readonly open: boolean;
  readonly kicker: string;
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ComponentChildren;
  readonly footer: ComponentChildren;
  /** The control that takes focus at opening (the mockup focuses its justification field); the close button otherwise. */
  readonly initialFocus?: () => HTMLElement | null;
}

/** PORT of the mockup's audit-logged modal (`#graduateModalBackdrop > .audit-modal`): head, body, footer. */
export function AuditModal({
  open,
  kicker,
  title,
  onClose,
  children,
  footer,
  initialFocus,
}: AuditModalProps) {
  const close = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const { ref } = useModalDialog(open, onClose, () => initialFocus?.() ?? close.current);
  return (
    <dialog
      ref={ref}
      class="modal-backdrop"
      aria-labelledby={titleId}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div class="audit-modal">
        <div class="modal-head">
          <div>
            <div class="drawer-kicker mono">{kicker}</div>
            <h2 class="drawer-title" id={titleId}>
              {title}
            </h2>
          </div>
          <button
            ref={close}
            type="button"
            class="drawer-close-btn"
            aria-label="Close modal"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>
        <div class="modal-body">{children}</div>
        <div class="modal-footer">{footer}</div>
      </div>
    </dialog>
  );
}

/**
 * Sets an element's inline `width` through the CSSOM (`element.style`), which `style-src 'self'` allows, where the mockup wrote a `style`
 * attribute, which it would refuse (ADR-S-T7-05/09). `pct` is clamped to 0..100.
 */
export function useWidthPct<T extends HTMLElement>(pct: number) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    ref.current?.style.setProperty('width', `${String(Math.max(0, Math.min(100, pct)))}%`);
  }, [pct]);
  return ref;
}

export function Bar({ class: cls, pct }: { readonly class: string; readonly pct: number }) {
  const ref = useWidthPct<HTMLDivElement>(pct);
  return <div ref={ref} class={cls} />;
}
