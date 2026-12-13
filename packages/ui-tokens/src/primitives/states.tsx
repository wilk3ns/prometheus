import type { ComponentChildren } from 'preact';
import type { ProblemMessage } from '../problem/index.js';
import { Button } from './button.js';
import { cx } from './cx.js';
import styles from './states.module.css';

/**
 * Decorative loading placeholder (hidden from assistive technology). The region that is loading carries `aria-busy="true"` and the surface
 * keeps the skeleton the same size as the content it stands for, so the swap does not shift the layout (CLS budget).
 */
export function Skeleton({
  shape = 'text',
  lines = 1,
  class: extra,
}: {
  readonly shape?: 'text' | 'heading' | 'block';
  readonly lines?: number;
  readonly class?: string;
}) {
  const count = shape === 'text' ? Math.max(1, Math.floor(lines)) : 1;
  return (
    <div aria-hidden="true" class={extra}>
      {Array.from({ length: count }, (_, i) => (
        <span key={i} class={cx(styles['skeleton'], styles[shape])} />
      ))}
    </div>
  );
}

type Heading = 'h2' | 'h3' | 'h4';

export interface EmptyStateProps {
  readonly title: ComponentChildren;
  readonly children?: ComponentChildren;
  readonly action?: ComponentChildren;
  /** The heading level that fits the surrounding outline. */
  readonly as?: Heading;
  readonly class?: string;
}

export function EmptyState({ title, children, action, as: Tag = 'h2', class: extra }: EmptyStateProps) {
  return (
    <section class={cx(styles['state'], extra)}>
      <Tag class={styles['stateTitle']}>{title}</Tag>
      {children !== undefined && <div class={styles['stateBody']}>{children}</div>}
      {action !== undefined && <div class={styles['stateAction']}>{action}</div>}
    </section>
  );
}

export interface ErrorStateProps {
  /** From `problemMessage()` of `@prometheus/ui-tokens/problem`. */
  readonly message: ProblemMessage;
  /** Wired to the message's action button (retry, refresh, sign in, ...); without it no button is shown. */
  readonly onAction?: () => void;
  /**
   * Regulated text the surface rendered verbatim from `@prometheus/copy` for `message.copyKeys` (it replaces the generic body; this
   * component never phrases regulated text itself).
   */
  readonly children?: ComponentChildren;
  /** The verbatim regulated title for `message.copyKeys.title`, when there is one. */
  readonly title?: ComponentChildren;
  readonly as?: Heading;
  readonly class?: string;
}

export function ErrorState({
  message,
  onAction,
  children,
  title,
  as: Tag = 'h2',
  class: extra,
}: ErrorStateProps) {
  return (
    <section
      role="alert"
      class={cx(
        styles['state'],
        message.tone === 'error' ? styles['errorState'] : styles['warningState'],
        extra,
      )}
    >
      <Tag class={styles['stateTitle']}>{title ?? message.title}</Tag>
      <div class={styles['stateBody']}>{children ?? message.body}</div>
      {onAction !== undefined && message.actionLabel !== null && (
        <div class={styles['stateAction']}>
          <Button variant="ink" onClick={onAction}>
            {message.actionLabel}
          </Button>
        </div>
      )}
    </section>
  );
}
