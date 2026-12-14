import type { ComponentChildren } from 'preact';
import { createPortal } from 'preact/compat';
import { useLayoutEffect, useRef } from 'preact/hooks';

/**
 * PORT of the mockup's modal grammar (vault mockup/dashboard.html `.modal-backdrop[role=dialog][aria-modal]` > `.modal-panel`; its
 * `openModal` / `closeModal` and the `[data-close-modal]` buttons) with the accessibility the mockup lacks: rendered into <body> with the
 * app behind it inert, focus moved to the first control (or `initialFocus`), Tab kept inside the panel, Escape and a backdrop click close
 * it, and focus returns to the opener when it closes (after #app is interactive again).
 */
export function Modal(props: {
  readonly id: string;
  readonly labelledBy: string;
  readonly panelClass: string;
  readonly onClose: () => void;
  readonly returnFocus?: HTMLElement | null;
  readonly children: ComponentChildren;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const onClose = useRef(props.onClose);
  onClose.current = props.onClose;

  useLayoutEffect(() => {
    const app = document.getElementById('app');
    if (app !== null) app.inert = true;
    const opener = props.returnFocus ?? (document.activeElement as HTMLElement | null);
    const focusables = (): HTMLElement[] =>
      panel.current === null
        ? []
        : [
            ...panel.current.querySelectorAll<HTMLElement>(
              'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          ];
    // the first action after the close button (the mockup's head close is the first control; a reader starts on the content)
    const all = focusables();
    (all[1] ?? all[0] ?? panel.current)?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusables();
      const first = list[0];
      const last = list[list.length - 1];
      if (first === undefined || last === undefined) {
        event.preventDefault();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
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
      opener?.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bound once for the dialog's life
  }, []);

  return createPortal(
    <div
      class="modal-backdrop"
      id={props.id}
      role="dialog"
      aria-modal="true"
      aria-labelledby={props.labelledBy}
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div class={`modal-panel ${props.panelClass}`} ref={panel} tabIndex={-1}>
        {props.children}
      </div>
    </div>,
    document.body,
  );
}
