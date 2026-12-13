import { ApiProblemError, createApiClient, failureView, type ApiClient } from '@prometheus/api-client';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { problemMessage } from '@prometheus/ui-tokens/problem';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { carryTokenAcrossLanguageLinks, takeFragmentToken } from './fragment-token';

/**
 * The shared state machine of the two 1-tap mailbox views (unsubscribe, reminder mute): read the fragment token, wait for the person's
 * tap (a mail scanner that runs scripts never taps, so it never acts), POST once, then show the outcome. A 404 is the server's uniform
 * answer for a forged, expired or unknown token; every other failure is the shared RFC 9457 presenter's localized message with a retry.
 * No storage, no telemetry, no navigation: the token never leaves this closure except in the one same-origin POST body or path.
 * T7 M-A3R: drawn in the derived page grammar of the ported landing chrome (mockup/pages.css: the landing's heading, calm status boxes,
 * charcoal pill answers), not with the ui-tokens primitives, whose layered styles the landing's unlayered sheet would override.
 */
export type ActionState =
  /** Server render and the first client render: no action is offered until the token has been read (no dead pre-hydration taps). */
  | { readonly kind: 'reading' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'sending'; readonly choice: string }
  | { readonly kind: 'done' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'failed'; readonly title: string; readonly body: string; readonly retry: boolean };

export interface TokenActionProps {
  readonly locale: UiLocale;
  readonly fragmentKey: 'u' | 'm';
  readonly title: string;
  readonly invalidText: string;
  readonly incompleteText: string;
  /** Renders the choices; `send(choice)` posts. */
  readonly choices: (send: (choice: string) => void, state: ActionState) => ComponentChildren;
  readonly perform: (client: ApiClient, token: string, choice: string) => Promise<void>;
  readonly done: ComponentChildren;
  /** Test seam (happy-dom has no page origin): defaults to a same-origin client. */
  readonly client?: ApiClient;
}

export function TokenAction(props: TokenActionProps) {
  const { locale, fragmentKey, title, invalidText, incompleteText, choices, perform, done } = props;
  const token = useRef<string | null>(null);
  const [state, setState] = useState<ActionState>({ kind: 'reading' });
  const outcome = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const read = takeFragmentToken(fragmentKey);
    if (read.kind === 'token') {
      token.current = read.token;
      setState({ kind: 'ready' });
    } else setState({ kind: read.kind === 'missing' ? 'incomplete' : 'invalid' });
    // a language switch keeps the action (R3b N-5): the token rides the next URL's fragment, from this closure only
    return carryTokenAcrossLanguageLinks(fragmentKey, () => token.current);
  }, [fragmentKey]);

  // move focus to the outcome so a keyboard or screen-reader user lands on what happened
  useEffect(() => {
    if (state.kind === 'done' || state.kind === 'failed' || state.kind === 'invalid')
      outcome.current?.focus();
  }, [state.kind]);

  const send = (choice: string): void => {
    const value = token.current;
    if (value === null || state.kind === 'sending') return;
    setState({ kind: 'sending', choice });
    const client = props.client ?? createApiClient();
    perform(client, value, choice).then(
      () => {
        token.current = null;
        setState({ kind: 'done' });
      },
      (error: unknown) => {
        if (error instanceof ApiProblemError && error.problem.status === 404) {
          token.current = null;
          setState({ kind: 'invalid' });
          return;
        }
        const message = problemMessage(failureView(error), locale);
        setState({
          kind: 'failed',
          title: message?.title ?? '',
          body: message?.body ?? '',
          retry: message?.action !== 'none',
        });
      },
    );
  };

  return (
    <div class="page-view">
      <h1 class="section-h2 page-title">{title}</h1>
      <div ref={outcome} tabIndex={-1} class="page-outcome">
        {state.kind === 'done' && <Status tone="success">{done}</Status>}
        {state.kind === 'invalid' && <Status tone="error">{invalidText}</Status>}
        {state.kind === 'incomplete' && <Status tone="warning">{incompleteText}</Status>}
        {state.kind === 'failed' && (
          <Status tone="error" title={state.title}>
            {state.body}
          </Status>
        )}
      </div>
      {(state.kind === 'ready' || state.kind === 'sending' || state.kind === 'failed') &&
        choices(send, state)}
    </div>
  );
}

/** An outcome line: `alert` for a failure, `status` otherwise (announced without moving the reader). */
function Status(props: {
  readonly tone: 'success' | 'warning' | 'error';
  readonly title?: string;
  readonly children: ComponentChildren;
}) {
  return (
    <div class={`page-status is-${props.tone}`} role={props.tone === 'error' ? 'alert' : 'status'}>
      {props.title !== undefined && props.title !== '' && (
        <strong class="page-status-title">{props.title}</strong>
      )}
      {props.children}
    </div>
  );
}

/** One choice button: the landing's charcoal pill, busy while its own request is in flight (never Ember: a consent surface, ENG-T7 1.1). */
export function Choice(props: {
  readonly value: string;
  readonly state: ActionState;
  readonly send: (choice: string) => void;
  readonly children: ComponentChildren;
}) {
  const busy = props.state.kind === 'sending' && props.state.choice === props.value;
  return (
    <button
      type="button"
      class="btn btn-dark btn-full page-choice"
      aria-busy={busy ? true : undefined}
      aria-disabled={props.state.kind === 'sending' ? true : undefined}
      onClick={() => props.send(props.value)}
    >
      {props.children}
    </button>
  );
}
