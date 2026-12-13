import type {
  ComponentChildren,
  InputHTMLAttributes,
  PartialInputHTMLAttributes,
  TextareaHTMLAttributes,
} from 'preact';
import { useId } from 'preact/hooks';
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
