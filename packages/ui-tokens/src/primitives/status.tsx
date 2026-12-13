import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { UI_LABELS, type UiLocale } from '../locale.js';
import { cx } from './cx.js';
import styles from './status.module.css';

export type StatusTone = 'info' | 'success' | 'warning' | 'error';

/**
 * An inline status message. `error` is announced assertively (`role="alert"`); the other tones politely (`role="status"`). Render it in
 * place of the content it explains, at a reserved position, so it does not push the page around.
 */
export interface InlineStatusProps {
  readonly tone?: StatusTone;
  readonly title?: ComponentChildren;
  readonly children?: ComponentChildren;
  /** A button or link (e.g. the `ProblemMessage` action). */
  readonly action?: ComponentChildren;
  readonly class?: string;
}

export function InlineStatus({ tone = 'info', title, children, action, class: extra }: InlineStatusProps) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      class={cx(styles['status'], tone !== 'info' && styles[tone], extra)}
    >
      {title !== undefined && <p class={styles['title']}>{title}</p>}
      {children !== undefined && <div class={styles['text']}>{children}</div>}
      {action !== undefined && <div class={styles['action']}>{action}</div>}
    </div>
  );
}

export interface ToastItem {
  readonly id: string;
  readonly tone?: StatusTone;
  readonly message: string;
  /** Auto-dismiss after this many ms (paused while hovered or focused); omit for a toast the person closes. */
  readonly timeoutMs?: number;
}

/**
 * A polite live region for transient confirmations. Errors that block a task belong in an `InlineStatus` next to the task, not in a
 * toast. The region stays mounted (empty) so additions are announced.
 */
export interface ToastRegionProps {
  readonly toasts: readonly ToastItem[];
  readonly onDismiss: (id: string) => void;
  readonly locale: UiLocale;
}

export function ToastRegion({ toasts, onDismiss, locale }: ToastRegionProps) {
  return (
    <section class={styles['region']} aria-label={UI_LABELS[locale].notifications} aria-live="polite">
      {toasts.map((toast) => (
        <Toast key={toast.id} toast={toast} onDismiss={onDismiss} label={UI_LABELS[locale].dismiss} />
      ))}
    </section>
  );
}

function Toast({
  toast,
  onDismiss,
  label,
}: {
  readonly toast: ToastItem;
  readonly onDismiss: (id: string) => void;
  readonly label: string;
}) {
  const [paused, setPaused] = useState(false);
  const { id, timeoutMs } = toast;
  useEffect(() => {
    if (timeoutMs === undefined || paused) return;
    const timer = setTimeout(() => onDismiss(id), timeoutMs);
    return () => clearTimeout(timer);
  }, [id, timeoutMs, paused, onDismiss]);
  const tone = toast.tone ?? 'info';
  return (
    <div
      class={cx(styles['toast'], tone !== 'info' && styles[tone])}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusIn={() => setPaused(true)}
      onFocusOut={() => setPaused(false)}
    >
      <p>{toast.message}</p>
      <button type="button" class={styles['dismiss']} aria-label={label} onClick={() => onDismiss(id)}>
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M5 5l10 10M15 5L5 15"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            vector-effect="non-scaling-stroke"
          />
        </svg>
      </button>
    </div>
  );
}
