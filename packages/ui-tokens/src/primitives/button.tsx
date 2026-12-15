import type {
  ButtonHTMLAttributes,
  ComponentChildren,
  PartialAnchorHTMLAttributes,
  TargetedMouseEvent,
} from 'preact';
import styles from './button.module.css';
import { cx } from './cx.js';

/**
 * `primary` is the Accessible Ember CTA: at most ONE per viewport and none on the Parent Pulse or a consent surface (ENG-T7 1.1). It is
 * marked `data-cta="primary"` so the e2e gate (ADR-S-T7-05/16) can count it; every other action is `ink`, `neutral` or `quiet`.
 */
export type ButtonVariant = 'primary' | 'ink' | 'neutral' | 'quiet';
export type ButtonSize = 'md' | 'sm';

/** The selector the one-primary-CTA-per-viewport gate counts. */
export const PRIMARY_CTA_SELECTOR = '[data-cta="primary"]';

interface Look {
  readonly variant?: ButtonVariant | undefined;
  /** `sm` is for dense operator surfaces; touch surfaces keep the 44 px `md`. */
  readonly size?: ButtonSize | undefined;
  readonly block?: boolean | undefined;
  readonly class?: string | undefined;
  readonly children?: ComponentChildren;
}

const lookClass = ({ variant = 'neutral', size = 'md', block = false, class: extra }: Look): string =>
  cx(styles['button'], styles[variant], size === 'sm' && styles['sm'], block && styles['block'], extra);

export interface ButtonProps
  extends
    Look,
    Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'class' | 'className' | 'style' | 'size' | 'children'> {
  /** Shows a spinner, sets `aria-busy` and ignores clicks while keeping focus (a disabled button would drop it). */
  readonly loading?: boolean;
}

export function Button({
  variant,
  size,
  block,
  class: extra,
  loading = false,
  type = 'button',
  onClick,
  children,
  ...rest
}: ButtonProps) {
  const guarded = loading
    ? (event: TargetedMouseEvent<HTMLButtonElement>) => {
        event.preventDefault();
      }
    : onClick;
  return (
    <button
      {...rest}
      type={type}
      class={lookClass({ variant, size, block, class: extra })}
      data-cta={variant === 'primary' ? 'primary' : undefined}
      aria-busy={loading ? true : undefined}
      aria-disabled={loading ? true : rest['aria-disabled']}
      onClick={guarded}
    >
      {loading && <span class={styles['spinner']} aria-hidden="true" />}
      {children}
    </button>
  );
}

export type ButtonLinkProps = Look &
  Omit<
    PartialAnchorHTMLAttributes<HTMLAnchorElement>,
    'class' | 'className' | 'style' | 'children' | 'role' | 'href'
  > & {
    readonly href: string;
  };

/** A navigation that looks like a button (a landing CTA is a link, not a button). */
export function ButtonLink({ variant, size, block, class: extra, children, href, ...rest }: ButtonLinkProps) {
  return (
    <a
      {...rest}
      href={href}
      class={lookClass({ variant, size, block, class: extra })}
      data-cta={variant === 'primary' ? 'primary' : undefined}
    >
      {children}
    </a>
  );
}
