import { failureView } from '@prometheus/api-client';
import { problemMessage } from '@prometheus/ui-tokens/problem';
import type { ComponentChildren } from 'preact';
import styles from './ops.module.css';

/**
 * The cockpit's quiet states, drawn with the mockup's own `.triage-empty` box (dashed hairline on Parchment) so a panel that has nothing
 * to show keeps its place and its rhythm: loading, an honest "not measured yet", a restriction, an error.
 */
export function Note({
  children,
  testId,
}: {
  readonly children: ComponentChildren;
  readonly testId?: string;
}) {
  return (
    <div class="triage-empty" data-testid={testId}>
      {children}
    </div>
  );
}

export function Loading({ what }: { readonly what: string }) {
  return (
    <div class="triage-empty" role="status" aria-busy="true">
      Loading {what}…
    </div>
  );
}

/** A panel the server has no route for yet (CONTRACT_GAP): the mockup's panel stays, its figures are not invented. */
export function NotMeasured({ what }: { readonly what: string }) {
  return <Note testId="not-measured">{what}: not measured by the server yet.</Note>;
}

/** The ops-api's refusal (or a failure) in the shared problem presenter's words, never the server's own text. */
export function ProblemNote({ error, onRetry }: { readonly error: unknown; readonly onRetry?: () => void }) {
  const view = failureView(error);
  const message = problemMessage(view, 'en');
  const forbidden = view.status === 403;
  return (
    <div class="triage-empty" role="alert" data-testid={forbidden ? 'forbidden' : 'problem'}>
      <strong>{message?.title ?? 'Something went wrong'}</strong> {message?.body ?? ''}
      {onRetry !== undefined && message?.action === 'retry' ? (
        <>
          {' '}
          <button type="button" class="link-btn mono" onClick={onRetry}>
            {message.actionLabel ?? 'Retry'}
          </button>
        </>
      ) : null}
    </div>
  );
}

/**
 * The mockup's `.table-scroll` wrapper for a wide Swiss table: a keyboard user can scroll it (focusable, named region; axe
 * scrollable-region-focusable) when the columns outgrow a 1024px canvas.
 */
export function TableScroll({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ComponentChildren;
}) {
  return (
    <div class={`table-scroll ${styles.scroll}`} tabIndex={0} role="region" aria-label={label}>
      {children}
    </div>
  );
}
