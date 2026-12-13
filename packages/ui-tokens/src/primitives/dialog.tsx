import type { ComponentChildren, TargetedEvent, TargetedKeyboardEvent } from 'preact';
import { useEffect, useId, useRef } from 'preact/hooks';
import { UI_LABELS, type UiLocale } from '../locale.js';
import { cx } from './cx.js';
import styles from './dialog.module.css';

/**
 * A modal on the native `<dialog>` (`showModal()`): the browser provides the focus containment, the inert background and the top layer; this
 * component adds the labelled header, Escape handling and the focus return. `dismissible={false}` (a step-up or a payment in flight)
 * hides the close button and holds against every native close request: Escape is cancelled at `keydown` (so Chromium's close watcher
 * never sees it, including a second Escape without user activation, whose `cancel` is not cancelable), and should the browser still
 * close it (another close request), it is reopened at once without `onClose`. The surface then owns every way out (ADR-S-T7-14).
 */
export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: ComponentChildren;
  readonly description?: ComponentChildren;
  readonly children?: ComponentChildren;
  /** Footer buttons, in reading order (the primary action last). */
  readonly actions?: ComponentChildren;
  readonly locale: UiLocale;
  readonly dismissible?: boolean;
  readonly size?: 'md' | 'wide';
  readonly class?: string;
}

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  actions,
  locale,
  dismissible = true,
  size = 'md',
  class: extra,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      opener.current = document.activeElement;
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // focus goes back to whatever opened the dialog, also when it unmounts while open
  useEffect(
    () => () => {
      const dialog = ref.current;
      if (dialog?.open === true) dialog.close();
      const target = opener.current;
      if (target instanceof HTMLElement && target.isConnected) target.focus();
    },
    [],
  );

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDialogElement>) => {
    if (!dismissible && event.key === 'Escape') event.preventDefault();
  };

  const onCancel = (event: TargetedEvent<HTMLDialogElement>) => {
    event.preventDefault();
    if (dismissible) onClose();
  };

  const onNativeClose = () => {
    const dialog = ref.current;
    if (!dismissible && open && dialog?.isConnected === true && !dialog.open) {
      // the browser closed it anyway (a non-cancelable close request): the surface still owns the exit, so it stays open
      dialog.showModal();
      return;
    }
    const target = opener.current;
    opener.current = null;
    if (target instanceof HTMLElement && target.isConnected) target.focus();
    if (open) onClose();
  };

  return (
    <dialog
      ref={ref}
      class={cx(styles['dialog'], size === 'wide' && styles['wide'], extra)}
      aria-labelledby={titleId}
      aria-describedby={description === undefined ? undefined : descriptionId}
      onKeyDown={onKeyDown}
      onCancel={onCancel}
      onClose={onNativeClose}
    >
      <div class={styles['header']}>
        <div>
          <h2 id={titleId} class={styles['title']}>
            {title}
          </h2>
          {description !== undefined && (
            <p id={descriptionId} class={styles['description']}>
              {description}
            </p>
          )}
        </div>
        {dismissible && (
          <button
            type="button"
            class={styles['close']}
            aria-label={UI_LABELS[locale].close}
            onClick={onClose}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path
                d="M5 5l10 10M15 5L5 15"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                vector-effect="non-scaling-stroke"
              />
            </svg>
          </button>
        )}
      </div>
      <div class={styles['body']}>{children}</div>
      {actions !== undefined && <div class={styles['actions']}>{actions}</div>}
    </dialog>
  );
}
