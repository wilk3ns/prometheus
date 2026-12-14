import { ENTRIES, type CopyKey } from '@prometheus/copy/strings';
import type { Attestation } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useState } from 'preact/hooks';

/**
 * The mockup's consent row (vault mockup/dashboard.html `label.consent-row` > `.consent-tap-box` (hidden native checkbox + drawn
 * `.consent-visual`) + `.consent-copy`), carrying the invariants of ui-tokens `ConsentCheckbox` (ENG-T7 1.1 item 2, legal/01 VÕS § 53(4)
 * p 7¹). `ConsentCheckbox` itself draws the primitives' own checkbox markup, which is not the mockup's (founder rule 2026-12-14: a shared
 * primitive is used only where it reproduces the mockup element), so the row re-states its contract here, exactly:
 *  - it owns its state, which starts `false` on every mount; there is no prop that can set it (no `checked`, no `defaultChecked`);
 *  - `autocomplete="off"` keeps the browser from restoring a tick on reload or back/forward;
 *  - `data-consent` is what the first-paint check (tests/e2e-web/support/consent.ts) watches;
 *  - re-consent = remount with a new `key` (the surface keys every row by language + quote, so a language switch or a new price asks
 *    again);
 *  - R7/M-B4 H-5: the answer dies with the box instance: every mount reports `onChange(false)` before the first paint, so whatever the
 *    parent remembered for an earlier instance (a tick given in az, then ru, then az again) is cleared and only a tick on THIS box counts.
 * The text is the COPY-U1 string, verbatim, passed as children by the caller.
 */
export function ConsentRow(props: {
  readonly rowId: string;
  readonly id: string;
  readonly variant: 'plain' | 'tinted' | 'inner';
  readonly onChange: (checked: boolean) => void;
  readonly describedBy?: string;
  readonly children: ComponentChildren;
  /** no way in: a consent is never pre-ticked */
  readonly checked?: never;
  readonly defaultChecked?: never;
}) {
  const [checked, setChecked] = useState(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance: the parent forgets any earlier box's answer
  useLayoutEffect(() => props.onChange(false), []);
  const variant =
    props.variant === 'tinted'
      ? ' consent-row-tinted'
      : props.variant === 'inner'
        ? ' consent-row-inner'
        : '';
  return (
    <label class={`consent-row${variant}`} id={props.rowId}>
      <span class="consent-tap-box">
        <input
          type="checkbox"
          class="consent-checkbox"
          id={props.id}
          data-consent=""
          autoComplete="off"
          checked={checked}
          aria-describedby={props.describedBy}
          onChange={(event) => {
            const next = event.currentTarget.checked;
            setChecked(next);
            props.onChange(next);
          }}
        />
        <span class="consent-visual" aria-hidden="true" />
      </span>
      <span class="consent-copy">{props.children}</span>
    </label>
  );
}

/** The attestations to send: each ticked key with the SHA-256 of the exact `locale` text shown (the server re-derives and compares). */
export function attestationsFor(locale: UiLocale, keys: readonly CopyKey[]): Attestation[] {
  return keys.map((key) => {
    const entry = ENTRIES[key];
    if (entry === undefined) throw new Error(`unknown copy key ${key}`);
    return { copy_key: key, copy_sha256: entry.sha256[locale] };
  });
}
