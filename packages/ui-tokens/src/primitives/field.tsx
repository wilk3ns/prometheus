import type {
  ComponentChildren,
  InputHTMLAttributes,
  PartialInputHTMLAttributes,
  TextareaHTMLAttributes,
} from 'preact';
import { useId, useLayoutEffect, useState } from 'preact/hooks';
import { cx } from './cx.js';
import styles from './field.module.css';

/**
 * Labelled fields with hint and error wired through `aria-describedby` / `aria-invalid` (WCAG 1.3.1, 3.3.1). The error is the surface's
 * localized message (e.g. `ProblemMessage.fieldErrors`), never a raw server string.
 */

const describedBy = (...ids: (string | false | undefined)[]): string | undefined => {
  const joined = ids.filter((id): id is string => typeof id === 'string').join(' ');
  return joined === '' ? undefined : joined;
};

interface FieldText {
  readonly label: ComponentChildren;
  readonly hint?: ComponentChildren;
  readonly error?: string | null;
}

type InputBase = Omit<
  PartialInputHTMLAttributes<HTMLInputElement>,
  'class' | 'className' | 'style' | 'type' | 'role' | 'label' | 'checked' | 'defaultChecked'
>;

export interface TextFieldProps extends FieldText, InputBase {
  readonly type?: 'text' | 'email' | 'tel' | 'url' | 'search' | 'password' | 'number' | 'date';
  readonly class?: string;
}

export function TextField({ label, hint, error, id, class: extra, type = 'text', ...input }: TextFieldProps) {
  const auto = useId();
  const inputId = typeof id === 'string' ? id : auto;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const invalid = typeof error === 'string' && error !== '';
  // Preact types <input> as a union discriminated by `type`; every member allowed here is a plain text-entry control
  const attributes = {
    ...input,
    id: inputId,
    type,
    class: cx(styles['control'], invalid && styles['invalid']),
    'aria-invalid': invalid ? true : undefined,
    'aria-describedby': describedBy(hint !== undefined && hintId, invalid && errorId),
  } as InputHTMLAttributes<HTMLInputElement>;
  return (
    <div class={cx(styles['field'], extra)}>
      <label for={inputId} class={styles['label']}>
        {label}
      </label>
      {hint !== undefined && (
        <p id={hintId} class={styles['hint']}>
          {hint}
        </p>
      )}
      <input {...attributes} />
      {invalid && (
        <p id={errorId} class={styles['error']}>
          {error}
        </p>
      )}
    </div>
  );
}

export interface TextAreaProps
  extends
    FieldText,
    Omit<
      TextareaHTMLAttributes<HTMLTextAreaElement>,
      'class' | 'className' | 'style' | 'value' | 'maxLength'
    > {
  readonly value: string;
  /** Hard limit in characters (code points, as the server counts them). */
  readonly maxLength?: number;
  /** The counter turns amber from here (docs/11 ADR-11.3: 280 of 350). */
  readonly softLimit?: number;
  readonly class?: string;
}

export function TextArea({
  label,
  hint,
  error,
  id,
  class: extra,
  value,
  maxLength,
  softLimit,
  rows = 3,
  ...input
}: TextAreaProps) {
  const auto = useId();
  const inputId = typeof id === 'string' ? id : auto;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const counterId = `${inputId}-count`;
  const invalid = typeof error === 'string' && error !== '';
  const length = [...value].length;
  return (
    <div class={cx(styles['field'], extra)}>
      <label for={inputId} class={styles['label']}>
        {label}
      </label>
      {hint !== undefined && (
        <p id={hintId} class={styles['hint']}>
          {hint}
        </p>
      )}
      <textarea
        {...input}
        id={inputId}
        rows={rows}
        value={value}
        maxLength={maxLength}
        class={cx(styles['control'], invalid && styles['invalid'])}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy(
          hint !== undefined && hintId,
          maxLength !== undefined && counterId,
          invalid && errorId,
        )}
      />
      {maxLength !== undefined && (
        <div class={styles['meta']}>
          <span
            id={counterId}
            class={cx(
              styles['counter'],
              length >= maxLength
                ? styles['counterMax']
                : softLimit !== undefined && length >= softLimit && styles['counterSoft'],
            )}
          >
            {length} / {maxLength}
          </span>
        </div>
      )}
      {invalid && (
        <p id={errorId} class={styles['error']}>
          {error}
        </p>
      )}
    </div>
  );
}

export interface CheckboxProps extends InputBase {
  /** The checkbox text. Legal/consent text is passed verbatim from `@prometheus/copy`. */
  readonly label: ComponentChildren;
  /** Controlled and required: a consent box is never pre-checked by a default (ENG-T7 1.1). */
  readonly checked: boolean;
  readonly error?: string | null;
  /** Rendered under the label (e.g. a link to the full terms). */
  readonly children?: ComponentChildren;
  readonly class?: string;
}

export function Checkbox({ label, checked, error, id, class: extra, children, ...input }: CheckboxProps) {
  const auto = useId();
  const inputId = typeof id === 'string' ? id : auto;
  const errorId = `${inputId}-error`;
  const invalid = typeof error === 'string' && error !== '';
  return (
    <div class={cx(styles['check'], invalid && styles['invalid'], extra)}>
      <input
        {...input}
        id={inputId}
        type="checkbox"
        checked={checked}
        class={styles['checkInput']}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy(invalid && errorId)}
      />
      <label for={inputId} class={styles['checkLabel']}>
        {label}
      </label>
      {children !== undefined && <div class={styles['checkExtra']}>{children}</div>}
      {invalid && (
        <p id={errorId} class={cx(styles['error'], styles['checkExtra'])}>
          {error}
        </p>
      )}
    </div>
  );
}

/** The attribute every regulated consent input carries; the Playwright first-paint check (tests/e2e-web/support/consent.ts) finds it. */
export const CONSENT_INPUT_ATTRIBUTE = 'data-consent';

export interface ConsentCheckboxProps extends Omit<
  CheckboxProps,
  'checked' | 'onChange' | 'onInput' | 'onClick'
> {
  /** A consent box owns its state and always starts unticked: there is no way to pass one in. */
  readonly checked?: never;
  readonly defaultChecked?: never;
  /** The person's own act, as a boolean (the only way out of the component). */
  readonly onChange: (checked: boolean) => void;
}

/**
 * The checkbox for every regulated consent key (`checkout.waiver.service_scope`, `checkout.waiver.immediate_delivery`,
 * `vault.consent.art9_health_upload`; ENG-T7 1.1 item 2, legal/01 VÕS § 53(4) p 7¹): never pre-ticked by construction. It holds its own
 * state, which starts `false` on every mount; no prop can set it (a server draft or a "remembered" flag cannot render it ticked), and
 * `autocomplete="off"` keeps the browser from restoring a tick on reload or back/forward. The label is the verbatim copy key text.
 *
 * Re-consent (R2 NIT-C): there is no reset prop on purpose. When the terms the person consented to change under them (a 409
 * `PRICE_CHANGED` re-confirm, a new quote), the surface remounts the box with a new `key` (e.g. `key={quote.version}`), which starts it
 * unticked again, and clears its own copy of the answer in the same render. Never keep the old box mounted next to a reset parent state:
 * the tick on screen and the state the parent submits would diverge.
 */
export function ConsentCheckbox({
  onChange,
  checked: _checked,
  defaultChecked: _defaultChecked,
  ...rest
}: ConsentCheckboxProps) {
  const [checked, setChecked] = useState(false);
  // H-5: the answer dies with the box instance: every mount reports `false` before the first paint, so a parent can never count a tick
  // given on an earlier instance (a language round trip remounts the box unticked)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance
  useLayoutEffect(() => onChange(false), []);
  return (
    <Checkbox
      {...rest}
      data-consent=""
      autoComplete="off"
      checked={checked}
      onChange={(event) => {
        const next = event.currentTarget.checked;
        setChecked(next);
        onChange(next);
      }}
    />
  );
}
